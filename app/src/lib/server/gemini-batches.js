/**
 * Gemini batch translation runner.
 *
 * Selects untranslated units, sends them to the station's configured AI
 * provider via requestAi, processes the output with the shared parser,
 * and saves results via saveBatch.
 */

import { randomUUID } from 'node:crypto';
import { all, get, run } from '$lib/server/db.js';
import {
	aiApiKey,
	aiModel,
	aiReasoningEffort,
	buildPrompt,
	loadAiGuidelines,
	requestAi
} from '$lib/server/ai-client.js';
import { processAiOutput } from '$lib/server/ai-output.js';
import { saveBatch } from '$lib/server/translation-batches.js';

const DEFAULT_DAILY_LIMIT = 20;
const MAX_BATCH_LINES = 100;
const MAX_REFERENCE_UNITS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const AGENT_NAME = 'gemini';

// In-memory job store
const geminiJobs = new Map();

function bad(message) {
	throw Object.assign(new Error(message), { status: 400 });
}

function notFound(message) {
	throw Object.assign(new Error(message), { status: 404 });
}

function geminiDailyLimit() {
	const limit = parseInt(process.env.GEMINI_BATCH_DAILY_LIMIT || '', 10);
	return Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_DAILY_LIMIT;
}

/**
 * Prune jobs older than JOB_TTL_MS.
 */
function pruneJobs() {
	const cutoff = Date.now() - JOB_TTL_MS;
	for (const [jobId, job] of geminiJobs) {
		if (job.createdAt < cutoff) geminiJobs.delete(jobId);
	}
}

/**
 * Consume a daily request slot under a fixed agent nickname.
 * Returns {allowed, count, limit, remaining}.
 */
function consumeDailyRequest(nickname) {
	run("DELETE FROM ai_daily_usage WHERE usage_date < date('now', '+9 hours', '-30 days')");
	const limit = geminiDailyLimit();
	const result = run(
		`INSERT INTO ai_daily_usage(nickname, usage_date, request_count, updated_at)
		 VALUES($nickname, date('now', '+9 hours'), 1, datetime('now'))
		 ON CONFLICT(nickname, usage_date) DO UPDATE SET
		   request_count = ai_daily_usage.request_count + 1,
		   updated_at = datetime('now')
		 WHERE ai_daily_usage.request_count < $limit`,
		{ $nickname: nickname, $limit: limit }
	);
	const usage = get(
		`SELECT request_count FROM ai_daily_usage
		 WHERE nickname = $nickname AND usage_date = date('now', '+9 hours')`,
		{ $nickname: nickname }
	);
	const count = Number(usage?.request_count ?? 0);
	return {
		allowed: result.changes > 0,
		count,
		limit,
		remaining: Math.max(0, limit - count)
	};
}

/**
 * Build the SQL WHERE clause and params for unit selection.
 * Units must have blank translation_text AND no pending ai_suggestions row.
 */
function buildUnitQuery({ unit_ids, filters, limit }) {
	const conditions = ["(u.translation_text = '' OR u.translation_text IS NULL)"];
	const params = {};

	// Exclude units with pending (unaccepted) ai_suggestions
	conditions.push(
		`NOT EXISTS (SELECT 1 FROM ai_suggestions s WHERE s.unit_id = u.unit_id AND s.accepted_at IS NULL)`
	);

	if (unit_ids && Array.isArray(unit_ids) && unit_ids.length > 0) {
		if (unit_ids.length > MAX_BATCH_LINES) {
			bad(`unit_ids must contain at most ${MAX_BATCH_LINES} items.`);
		}
		const keys = unit_ids.map((id, i) => {
			const key = `$id${i}`;
			params[key] = String(id);
			return key;
		});
		conditions.push(`u.unit_id IN (${keys.join(', ')})`);
	}

	if (filters && typeof filters === 'object') {
		const filterableFields = ['source_type', 'category', 'speaker', 'scope_type', 'scope_id', 'source_file'];
		for (const field of filterableFields) {
			if (filters[field] !== undefined) {
				const key = `$f_${field}`;
				params[key] = String(filters[field]);
				conditions.push(`u.${field} = ${key}`);
			}
		}
	}

	const effectiveLimit = Math.min(limit || MAX_BATCH_LINES, MAX_BATCH_LINES);
	const sql = `
		SELECT u.unit_id, u.source_type, u.category, u.source_file, u.record_id,
		       u.field_path, u.speaker, u.original_text, u.translation_text
		FROM translation_units u
		WHERE ${conditions.join(' AND ')}
		ORDER BY u.source_type, u.category, u.source_file, u.record_id, u.line_no, u.field_path
		LIMIT $limit
	`;
	params.$limit = effectiveLimit;

	return { sql, params };
}

/**
 * Select units for translation. Only untranslated units without pending suggestions.
 */
function selectUnits({ unit_ids, filters, limit }) {
	const { sql, params } = buildUnitQuery({ unit_ids, filters, limit });
	return all(sql, params);
}

/**
 * Fetch reference rows (already-translated units) for context.
 * Returns up to MAX_REFERENCE_UNITS rows.
 */
function fetchReferenceRows(targetUnitIds) {
	if (!targetUnitIds.length) return [];
	// Get units in the same scope that are already translated
	const targetIdSet = new Set(targetUnitIds.map(String));

	// Find scopes of the target units
	const targetScopes = all(
		`SELECT DISTINCT source_type, category, source_file FROM translation_units WHERE unit_id IN (${
			targetUnitIds.map((_, i) => `$tid${i}`).join(', ')
		})`,
		Object.fromEntries(targetUnitIds.map((id, i) => [`$tid${i}`, String(id)]))
	);

	if (!targetScopes.length) return [];

	const conditions = ["(u.translation_text != '' AND u.translation_text IS NOT NULL)"];
	const params = {};

	// Exclude the target units themselves
	const idKeys = targetUnitIds.map((id, i) => {
		const key = `$tid${i}`;
		params[key] = String(id);
		return key;
	});
	conditions.push(`u.unit_id NOT IN (${idKeys.join(', ')})`);

	// Match at least one scope from the targets
	const scopeConditions = targetScopes.map((scope, si) => {
		const parts = [];
		if (scope.source_type) {
			const key = `$st${si}`;
			params[key] = scope.source_type;
			parts.push(`u.source_type = ${key}`);
		}
		if (scope.category) {
			const key = `$cat${si}`;
			params[key] = scope.category;
			parts.push(`u.category = ${key}`);
		}
		if (scope.source_file) {
			const key = `$sf${si}`;
			params[key] = scope.source_file;
			parts.push(`u.source_file = ${key}`);
		}
		return parts.length > 0 ? `(${parts.join(' AND ')})` : null;
	}).filter(Boolean);

	if (scopeConditions.length > 0) {
		conditions.push(`(${scopeConditions.join(' OR ')})`);
	}

	const rows = all(
		`SELECT u.unit_id, u.source_type, u.category, u.source_file, u.record_id,
		        u.field_path, u.speaker, u.original_text, u.translation_text
		 FROM translation_units u
		 WHERE ${conditions.join(' AND ')}
		 ORDER BY u.source_type, u.category, u.source_file, u.record_id, u.line_no, u.field_path
		 LIMIT $ref_limit`,
		{ ...params, $ref_limit: MAX_REFERENCE_UNITS }
	);

	return rows;
}

/**
 * Start a Gemini batch translation job.
 *
 * @param {object} options
 * @param {string[]} [options.unit_ids]  – explicit unit IDs (mutually exclusive with filters)
 * @param {object}   [options.filters]   – filter object (mutually exclusive with unit_ids)
 * @param {number}   [options.limit]     – max units to select (default 100)
 * @param {boolean}  [options.dry_run]   – if true, only select and report, don't call AI
 * @returns {object} job info including job_id, status, selected count
 */
export async function startGeminiBatch({ unit_ids, filters, limit, dry_run } = {}) {
	// Validate mutual exclusivity
	const hasUnitIds = Array.isArray(unit_ids) && unit_ids.length > 0;
	const hasFilters = filters !== undefined && filters !== null;

	if (hasUnitIds && hasFilters) {
		bad('Provide either unit_ids or filters, not both.');
	}
	if (!hasUnitIds && !hasFilters) {
		bad('Provide either unit_ids or filters.');
	}

	// Check API key
	if (!aiApiKey()) {
		throw Object.assign(new Error('AI API key is not configured. Set GEMINI_API_KEY, HYPER_API_KEY or OPENAI_API_KEY.'), { status: 503 });
	}

	pruneJobs();

	// Select units
	const units = selectUnits({ unit_ids, filters, limit });
	if (!units.length) {
		return { status: 'complete', selected: 0, message: 'No untranslated units matched the selection criteria.' };
	}

	// Check daily limit
	const usage = consumeDailyRequest(AGENT_NAME);
	if (!usage.allowed) {
		throw Object.assign(
			new Error(`Daily batch limit of ${usage.limit} reached. Try again tomorrow or increase GEMINI_BATCH_DAILY_LIMIT.`),
			{ status: 429 }
		);
	}

	// Check one-at-a-time lock
	const running = [...geminiJobs.values()].find((j) => j.status === 'processing');
	if (running) {
		throw Object.assign(new Error('A Gemini batch is already running. Wait for it to finish.'), { status: 409 });
	}

	const jobId = randomUUID();

	if (dry_run) {
		return {
			status: 'complete',
			job_id: jobId,
			dry_run: true,
			selected: units.length,
			units: units.map((u) => ({
				unit_id: u.unit_id,
				original_text: u.original_text,
				speaker: u.speaker,
				category: u.category,
				source_type: u.source_type
			}))
		};
	}

	// Create job entry
	geminiJobs.set(jobId, {
		createdAt: Date.now(),
		status: 'processing',
		dry_run: false,
		selected: units.length
	});

	// Run in background — lock is always released via finally
	runGeminiBatch(jobId, units).catch((err) => {
		console.error(`[gemini-batches] job=${jobId} failed:`, err.message);
	});

	return {
		status: 'processing',
		job_id: jobId,
		selected: units.length,
		dry_run: false
	};
}

/**
 * Background worker: call AI, process output, save via saveBatch.
 */
async function runGeminiBatch(jobId, units) {
	const job = geminiJobs.get(jobId);
	if (!job) return;

	try {
		const model = aiModel();
		const reasoningEffort = aiReasoningEffort();
		const guidelines = loadAiGuidelines();

		// Build payload: targets + reference rows
		const targetUnitIds = units.map((u) => u.unit_id);
		const referenceRows = fetchReferenceRows(targetUnitIds);

		const payload = [
			...units.map((u) => ({
				unit_id: u.unit_id,
				source_type: u.source_type,
				category: u.category,
				speaker: u.speaker,
				original_text: u.original_text,
				needs_translation: true
			})),
			...referenceRows.map((r) => ({
				unit_id: r.unit_id,
				source_type: r.source_type,
				category: r.category,
				speaker: r.speaker,
				original_text: r.original_text,
				translation_text: r.translation_text,
				needs_translation: false
			}))
		];

		const prompt = buildPrompt(guidelines, payload);

		console.info(`[gemini-batches] job=${jobId} starting model=${model} targets=${units.length} refs=${referenceRows.length}`);

		const aiResult = await requestAi(model, prompt, reasoningEffort);

		if (aiResult.failures) {
			const errorMsg = aiResult.stop
				? `The AI provider refused the request (HTTP ${aiResult.failures.at(-1)?.status}).`
				: 'AI upstream rejected every supported payload format.';
			job.status = 'complete';
			job.result = { error: errorMsg, failures: aiResult.failures };
			return;
		}

		// Process AI output using shared parser
		const { translations, warnings } = processAiOutput(aiResult.data, units);

		if (!translations.length) {
			job.status = 'complete';
			job.result = {
				error: 'No valid translations were produced.',
				warnings,
				source_echo_count: 0
			};
			return;
		}

		// Save via saveBatch — each translation needs base_revision and base_original_text
		const linesForSave = translations.map((t) => {
			const unit = units.find((u) => String(u.unit_id) === String(t.unit_id));
			return {
				unit_id: t.unit_id,
				translation_text: t.translation_text,
				base_revision: unit?.revision ?? 0,
				base_original_text: unit?.original_text ?? ''
			};
		});

		const batchResult = saveBatch({
			agent: AGENT_NAME,
			translations: linesForSave
		});

		job.status = 'complete';
		job.result = {
			ok: true,
			batch_id: batchResult.batch_id,
			saved: batchResult.counts.saved,
			unchanged: batchResult.counts.unchanged,
			rejected: batchResult.counts.rejected,
			warnings,
			details: batchResult
		};

		console.info(
			`[gemini-batches] job=${jobId} complete batch=${batchResult.batch_id} saved=${batchResult.counts.saved} rejected=${batchResult.counts.rejected}`
		);
	} catch (err) {
		console.error(`[gemini-batches] job=${jobId} error:`, err);
		const j = geminiJobs.get(jobId);
		if (j) {
			j.status = 'complete';
			j.result = { error: err.message || String(err) };
		}
	} finally {
		// Always release the lock by marking the job as complete
		const j = geminiJobs.get(jobId);
		if (j && j.status === 'processing') {
			j.status = 'complete';
			j.result = j.result || { error: 'Job completed unexpectedly.' };
		}
	}
}

/**
 * Get the status/result of a Gemini batch job.
 *
 * @param {string} jobId
 * @returns {object} job status including status, created_at, selected, result, error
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
		error: job.result?.error || null
	};
}