import { randomUUID } from 'node:crypto';
import { all, get, getDb, run } from '$lib/server/db.js';
import { processTranslationItems } from '$lib/server/ai-output.js';
import { agentCredit } from '$lib/server/agent-names.js';

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_DAILY_LIMIT = 5;
const MAX_BATCH_LINES = 100;

// In-memory job store (same pattern as ai-translate)
const geminiJobs = new Map();

function bad(message) {
	throw Object.assign(new Error(message), { status: 400 });
}

function notFound(message) {
	throw Object.assign(new Error(message), { status: 404 });
}

function geminiApiKey() {
	const key = process.env.GEMINI_API_KEY;
	if (!key) throw Object.assign(new Error('GEMINI_API_KEY is not configured.'), { status: 503 });
	return key;
}

function geminiDailyLimit() {
	const limit = parseInt(process.env.GEMINI_BATCH_DAILY_LIMIT || '', 10);
	return Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_DAILY_LIMIT;
}

/**
 * Select units for translation based on filters or explicit unit_ids.
 * Only selects untranslated units (empty translation_text).
 */
function selectUnits({ unit_ids, filters, limit }) {
	if (unit_ids && Array.isArray(unit_ids) && unit_ids.length > 0) {
		if (unit_ids.length > MAX_BATCH_LINES) {
			bad(`unit_ids must contain at most ${MAX_BATCH_LINES} items.`);
		}
		const keys = unit_ids.map((id, i) => {
			const key = `$id${i}`;
			return { key, value: String(id) };
		});
		const params = Object.fromEntries(keys.map(k => [k.key, k.value]));
		const placeholders = keys.map(k => k.key).join(', ');
		return all(
			`SELECT unit_id, source_type, category, source_file, record_id, field_path, speaker, original_text, translation_text, revision
			 FROM translation_units
			 WHERE unit_id IN (${placeholders}) AND translation_text IS NULL OR translation_text = ''
			 ORDER BY source_type, category, source_file, record_id, line_no, field_path
			 LIMIT ${limit || MAX_BATCH_LINES}`,
			params
		);
	}

	// Build filter conditions
	const conditions = ["(translation_text IS NULL OR translation_text = '')"];
	const params = {};

	if (filters && typeof filters === 'object') {
		const filterMap = {
			source_type: 'source_type',
			category: 'category',
			speaker: 'speaker',
			scope_type: 'scope_type',
			scope_id: 'scope_id',
			source_file: 'source_file'
		};
		for (const [key, column] of Object.entries(filterMap)) {
			if (filters[key] && typeof filters[key] === 'string') {
				const paramKey = `$${key}`;
				conditions.push(`${column} = ${paramKey}`);
				params[paramKey] = filters[key];
			}
		}
	}

	const whereClause = conditions.join(' AND ');
	const limitClause = limit ? `LIMIT ${Math.min(limit, MAX_BATCH_LINES)}` : `LIMIT ${MAX_BATCH_LINES}`;

	return all(
		`SELECT unit_id, source_type, category, source_file, record_id, field_path, speaker, original_text, translation_text, revision
		 FROM translation_units
		 WHERE ${whereClause}
		 ORDER BY source_type, category, source_file, record_id, line_no, field_path
		 ${limitClause}`,
		params
	);
}

/**
 * Check and consume daily usage. Returns the new count or throws 429.
 */
function consumeDailyUsage(jobId) {
	const limit = geminiDailyLimit();
	const result = run(
		`INSERT INTO ai_daily_usage(nickname, usage_date, request_count, updated_at)
		 VALUES($nickname, date('now', '+9 hours'), 1, datetime('now'))
		 ON CONFLICT(nickname, usage_date) DO UPDATE SET
		   request_count = ai_daily_usage.request_count + 1,
		   updated_at = datetime('now')
		 WHERE ai_daily_usage.request_count < $limit`,
		{ $nickname: `gemini:${jobId}`, $limit }
	);
	const usage = get(
		`SELECT request_count FROM ai_daily_usage WHERE nickname = $nickname AND usage_date = date('now', '+9 hours')`,
		{ $nickname: `gemini:${jobId}` }
	);
	if (!usage || usage.request_count > limit) {
		throw Object.assign(new Error(`Daily Gemini batch limit of ${limit} reached. Try again tomorrow.`), { status: 429 });
	}
	return usage.request_count;
}

/**
 * Build the prompt for Gemini translation.
 */
function buildGeminiPrompt(rows) {
	const systemPrompt = `You are a professional game localizer translating Japanese game text to English. Return a JSON array where each element has "unit_id" and "translation_text". Translate naturally for English-speaking players. Preserve placeholders like {name}, %s, {{var}} exactly. Do not return the source text unchanged.`;

	const userPrompt = rows.map(row => ({
		unit_id: row.unit_id,
		original_text: row.original_text,
		category: row.category,
		field_path: row.field_path,
		speaker: row.speaker || ''
	}));

	return `${systemPrompt}\n\nTranslate these ${rows.length} units:\n${JSON.stringify(userPrompt, null, 2)}`;
}

/**
 * Call the Gemini API to generate translations.
 */
async function callGemini(prompt, apiKey) {
	const url = `${GEMINI_API_BASE}/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;
	const body = {
		contents: [{ parts: [{ text: prompt }] }],
		generationConfig: {
			temperature: 0.3,
			maxOutputTokens: 8192
		}
	};

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => '');
		throw Object.assign(new Error(`Gemini API error ${response.status}: ${errorText.slice(0, 200)}`), {
			status: response.status === 429 ? 429 : 502
		});
	}

	const data = await response.json();
	const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
	if (!text) throw new Error('Gemini returned an empty response.');
	return text;
}

/**
 * Start a Gemini translation batch.
 */
export async function startGeminiBatch({ unit_ids, filters, limit, dry_run } = {}) {
	const apiKey = geminiApiKey();
	const jobId = randomUUID();

	// Check concurrency: only one job per caller at a time
	const existingJob = [...geminiJobs.values()].find(j => j.status === 'running');
	if (existingJob) {
		throw Object.assign(new Error('A Gemini batch is already running. Wait for it to finish.'), { status: 409 });
	}

	// Select units
	const rows = selectUnits({ unit_ids, filters, limit });
	if (!rows.length) {
		return { job_id: jobId, status: 'complete', dry_run: true, message: 'No untranslated units found.', selected: 0 };
	}

	// Consume daily usage (unless dry run)
	if (!dry_run) {
		consumeDailyUsage(jobId);
	}

	// Store job
	geminiJobs.set(jobId, {
		createdAt: Date.now(),
		status: 'running',
		dry_run: Boolean(dry_run),
		selected: rows.length,
		unit_ids: rows.map(r => r.unit_id)
	});

	if (dry_run) {
		geminiJobs.set(jobId, {
			...geminiJobs.get(jobId),
			status: 'complete',
			result: { selected: rows.length, unit_ids: rows.map(r => r.unit_id) }
		});
		return { job_id: jobId, status: 'complete', dry_run: true, selected: rows.length, unit_ids: rows.map(r => r.unit_id) };
	}

	// Run async (don't await)
	runGeminiBatch(jobId, rows, apiKey).catch(err => {
		const job = geminiJobs.get(jobId);
		if (job) {
			job.status = 'failed';
			job.error = err.message;
			console.error(`[gemini-batches] job ${jobId} failed:`, err.message);
		}
	});

	return { job_id: jobId, status: 'accepted', selected: rows.length };
}

/**
 * Run the actual Gemini translation and save results.
 */
async function runGeminiBatch(jobId, rows, apiKey) {
	try {
		const prompt = buildGeminiPrompt(rows);
		const rawText = await callGemini(prompt, apiKey);

		// Parse the response
		const { parseTranslationArray } = await import('$lib/server/ai-output.js');
		const parsed = parseTranslationArray(rawText);
		if (!Array.isArray(parsed)) throw new Error('Gemini response is not a JSON array.');

		// Process items
		const byId = new Map(rows.map(r => [String(r.unit_id), r]));
		const { translations, warnings, sourceEchoCount } = processTranslationItems(parsed, byId);

		// Check for excessive source echoes
		if (sourceEchoCount >= Math.max(3, Math.ceil(parsed.length * 0.5))) {
			throw new Error('Gemini returned the source data instead of a translation.');
		}

		// Save translations using the batch system
		const credit = agentCredit('gemini');
		const batchId = randomUUID();
		const db = getDb();
		const saved = [];
		const rejected = [];

		db.exec('BEGIN IMMEDIATE');
		try {
			for (const trans of translations) {
				const unit = get('SELECT * FROM translation_units WHERE unit_id = $id', { $id: trans.unit_id });
				if (!unit) {
					rejected.push({ unit_id: trans.unit_id, code: 'not_found', reason: 'unit does not exist.' });
					continue;
				}

				// Check if stale (original text changed)
				if (unit.original_text !== trans.original_text) {
					rejected.push({ unit_id: trans.unit_id, code: 'stale', reason: 'source text changed since selection.' });
					continue;
				}

				run(`UPDATE translation_units
					SET translation_text = $translation_text, status = 'translated', translator_name = $translator_name, updated_at = datetime('now')
					WHERE unit_id = $id`, { $id: trans.unit_id, $translation_text: trans.translation_text, $translator_name: credit });

				const stored = get('SELECT updated_at, revision FROM translation_units WHERE unit_id = $id', { $id: trans.unit_id });
				run(`INSERT INTO agent_batch_lines
					(batch_id, unit_id, original_text, previous_text, previous_status, previous_translator_name, translation_text, translator_name, saved_at, previous_updated_at)
					VALUES ($batch_id, $unit_id, $original_text, $previous_text, $previous_status, $previous_translator_name, $translation_text, $translator_name, $saved_at, $previous_updated_at)`,
					{
						$batch_id: batchId,
						$unit_id: trans.unit_id,
						$original_text: unit.original_text ?? '',
						$previous_text: unit.translation_text ?? '',
						$previous_status: unit.status ?? '',
						$previous_translator_name: unit.translator_name ?? '',
						$translation_text: trans.translation_text,
						$translator_name: credit,
						$saved_at: stored.updated_at,
						$previous_updated_at: unit.updated_at
					});

				saved.push({ unit_id: trans.unit_id, translation_text: trans.translation_text, revision: stored.revision });
			}

			if (saved.length) {
				run(`INSERT INTO agent_batches (batch_id, agent, overwrite_human, created_at)
					VALUES ($batch_id, $agent, 0, datetime('now'))`,
					{ $batch_id: batchId, $agent: credit });
			}

			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}

		// Update job
		const job = geminiJobs.get(jobId);
		if (job) {
			job.status = 'complete';
			job.result = {
				batch_id: saved.length ? batchId : null,
				saved: saved.length,
				rejected: rejected.length,
				warnings: warnings.length,
				source_echoes: sourceEchoCount
			};
		}
	} catch (err) {
		const job = geminiJobs.get(jobId);
		if (job) {
			job.status = 'failed';
			job.error = err.message;
		}
		throw err;
	}
}

/**
 * Get the status/result of a Gemini batch job.
 */
export function getGeminiBatch(jobId) {
	if (typeof jobId !== 'string' || !jobId.trim()) bad('job_id must be a non-empty string.');
	const job = geminiJobs.get(jobId);
	if (!job) notFound(`job ${jobId} was not found.`);
	return {
		job_id: jobId,
		status: job.status,
		created_at: new Date(job.createdAt).toISOString(),
		dry_run: job.dry_run,
		selected: job.selected,
		result: job.result,
		error: job.error
	};
}