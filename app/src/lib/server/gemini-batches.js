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
const DEFAULT_LIMIT = 40;
const MAX_BATCH_LINES = 100;
const MAX_REFERENCE_UNITS = 20;
const JOB_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PROVIDER_DEADLINE_MS = 30 * 60 * 1000; // 30 minutes
const PROVIDER_DEADLINE_MESSAGE = 'The AI provider did not answer within 30 minutes.';

const AGENT_NAME = 'gemini';
const AGENT_NICKNAME = '[agent] gemini';
const ALLOWED_OPTIONS = new Set(['unit_ids', 'filters', 'limit', 'dry_run']);
const FILTER_FIELDS = ['source_type', 'category', 'speaker', 'scope_type', 'scope_id', 'source_file'];

// In-memory job store
const geminiJobs = new Map();

function bad(message) {
	throw Object.assign(new Error(message), { status: 400 });
}

function notFound(message) {
	throw Object.assign(new Error(message), { status: 404 });
}

function withStatus(message, status, extra = {}) {
	return Object.assign(new Error(message), { status }, extra);
}

function geminiDailyLimit() {
	const raw = String(process.env.GEMINI_BATCH_DAILY_LIMIT ?? '').trim();
	if (!/^\d+$/.test(raw)) return DEFAULT_DAILY_LIMIT;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_DAILY_LIMIT;
}

/**
 * Validate the start options. All validation lives in the library so direct
 * callers and the HTTP route enforce the same rules.
 */
function validateOptions(options) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		bad('The request body must be a JSON object.');
	}
	for (const key of Object.keys(options)) {
		if (!ALLOWED_OPTIONS.has(key)) bad('Unknown option.');
	}

	const hasUnitIds = options.unit_ids !== undefined;
	const hasFilters = options.filters !== undefined;
	if (hasUnitIds && hasFilters) bad('Provide either unit_ids or filters, not both.');
	if (!hasUnitIds && !hasFilters) bad('Provide either unit_ids or filters.');

	let unitIds;
	if (hasUnitIds) {
		if (!Array.isArray(options.unit_ids) || options.unit_ids.length < 1 || options.unit_ids.length > MAX_BATCH_LINES) {
			bad(`unit_ids must contain 1 to ${MAX_BATCH_LINES} unit IDs.`);
		}
		const seen = new Set();
		unitIds = options.unit_ids.map((id) => {
			if (typeof id !== 'string' || !id.trim()) bad('Every unit_id must be a non-empty string.');
			if (seen.has(id)) bad('unit_ids must not contain duplicates.');
			seen.add(id);
			return id;
		});
	}

	let filters;
	if (hasFilters) {
		const value = options.filters;
		if (!value || typeof value !== 'object' || Array.isArray(value)) bad('filters must be an object.');
		const keys = Object.keys(value);
		if (keys.length === 0) bad('filters must contain at least one key.');
		for (const key of keys) {
			if (!FILTER_FIELDS.includes(key)) bad('Unknown filter.');
			if (typeof value[key] !== 'string' || !value[key].trim()) {
				bad('Every filter value must be a non-empty string.');
			}
		}
		filters = value;
	}

	let limit = DEFAULT_LIMIT;
	if (options.limit !== undefined) {
		if (!hasFilters) bad('limit is only valid with filters.');
		if (typeof options.limit !== 'number' || !Number.isInteger(options.limit) || options.limit < 1 || options.limit > MAX_BATCH_LINES) {
			bad(`limit must be a whole number from 1 to ${MAX_BATCH_LINES}.`);
		}
		limit = options.limit;
	}

	if (options.dry_run !== undefined && typeof options.dry_run !== 'boolean') {
		bad('dry_run must be a boolean.');
	}

	return { unitIds, filters, limit, dryRun: options.dry_run === true };
}

/**
 * Delete finished jobs more than 24 hours after they finished. A processing
 * job is never pruned.
 */
function pruneJobs(now = Date.now()) {
	for (const [jobId, job] of geminiJobs) {
		if (job.status === 'processing') continue;
		if (job.finishedAt && now - job.finishedAt >= JOB_TTL_MS) geminiJobs.delete(jobId);
	}
}

function isExpired(job, now = Date.now()) {
	if (job.status === 'processing') return false;
	return Boolean(job.finishedAt) && now - job.finishedAt >= JOB_TTL_MS;
}

/**
 * Consume a daily request slot under the fixed agent nickname, using the
 * existing JST day rule from the AI translate allowance.
 */
function consumeDailyRequest() {
	run("DELETE FROM ai_daily_usage WHERE usage_date < date('now', '+9 hours', '-30 days')");
	const limit = geminiDailyLimit();
	const result = run(
		`INSERT INTO ai_daily_usage(nickname, usage_date, request_count, updated_at)
		 VALUES($nickname, date('now', '+9 hours'), 1, datetime('now'))
		 ON CONFLICT(nickname, usage_date) DO UPDATE SET
		   request_count = ai_daily_usage.request_count + 1,
		   updated_at = datetime('now')
		 WHERE ai_daily_usage.request_count < $limit`,
		{ $nickname: AGENT_NICKNAME, $limit: limit }
	);
	return { allowed: result.changes > 0 };
}

const UNIT_COLUMNS = `u.unit_id, u.source_type, u.category, u.source_file, u.record_id,
	u.field_path, u.speaker, u.original_text, u.translation_text, u.revision`;

/**
 * Select untranslated units (blank translation after trimming) with no
 * ai_suggestions row at all. Returns { units, excluded }.
 */
function selectUnits({ unitIds, filters, limit }) {
	const conditions = [
		"trim(coalesce(u.translation_text, '')) = ''",
		'NOT EXISTS (SELECT 1 FROM ai_suggestions s WHERE s.unit_id = u.unit_id)'
	];
	const params = {};

	if (unitIds) {
		const keys = unitIds.map((id, i) => {
			const key = `$id${i}`;
			params[key] = id;
			return key;
		});
		conditions.push(`u.unit_id IN (${keys.join(', ')})`);
	}

	if (filters) {
		for (const field of FILTER_FIELDS) {
			if (filters[field] !== undefined) {
				const key = `$f_${field}`;
				params[key] = filters[field];
				conditions.push(`u.${field} = ${key}`);
			}
		}
	}

	let sql = `
		SELECT ${UNIT_COLUMNS}
		FROM translation_units u
		WHERE ${conditions.join(' AND ')}
		ORDER BY u.source_type, u.category, u.source_file, u.record_id, u.line_no, u.field_path
	`;
	if (filters) {
		params.$limit = limit;
		sql += ' LIMIT $limit';
	}
	const units = all(sql, params);

	let excluded = [];
	if (unitIds) {
		const requested = new Set(unitIds);
		const rows = all(
			`SELECT u.unit_id, u.translation_text,
			   EXISTS(SELECT 1 FROM ai_suggestions s WHERE s.unit_id = u.unit_id) AS has_suggestion
			 FROM translation_units u
			 WHERE u.unit_id IN (${unitIds.map((_, i) => `$id${i}`).join(', ')})`,
			Object.fromEntries(unitIds.map((id, i) => [`$id${i}`, id]))
		);
		const byId = new Map(rows.map((row) => [String(row.unit_id), row]));
		for (const id of unitIds) {
			if (!requested.has(id)) continue;
			const row = byId.get(String(id));
			if (!row) {
				excluded.push({ unit_id: id, code: 'not_found' });
			} else if (String(row.translation_text ?? '').trim() !== '') {
				excluded.push({ unit_id: id, code: 'already_translated' });
			} else if (row.has_suggestion) {
				excluded.push({ unit_id: id, code: 'has_suggestion' });
			}
		}
	}

	return { units, excluded };
}

/**
 * Reference rows: at most 20 already translated lines in total from the
 * targets' source files.
 */
function fetchReferenceRows(units) {
	if (!units.length) return [];
	const sourceFiles = [...new Set(units.map((u) => u.source_file).filter((file) => typeof file === 'string' && file))];
	if (!sourceFiles.length) return [];
	const params = {};
	const fileKeys = sourceFiles.map((file, i) => {
		const key = `$sf${i}`;
		params[key] = file;
		return key;
	});
	const targetKeys = units.map((unit, i) => {
		const key = `$tid${i}`;
		params[key] = String(unit.unit_id);
		return key;
	});
	return all(
		`SELECT u.unit_id, u.category, u.field_path, u.speaker, u.original_text, u.translation_text
		 FROM translation_units u
		 WHERE trim(coalesce(u.translation_text, '')) != ''
		   AND u.source_file IN (${fileKeys.join(', ')})
		   AND u.unit_id NOT IN (${targetKeys.join(', ')})
		 ORDER BY u.source_type, u.category, u.source_file, u.record_id, u.line_no, u.field_path
		 LIMIT ${MAX_REFERENCE_UNITS}`,
		params
	);
}

/**
 * Build the prompt payload with the same per-unit fields as the ai-translate route.
 */
function buildPromptPayload(units) {
	const referenceRows = fetchReferenceRows(units);
	return [
		...units.map((u) => ({
			unit_id: u.unit_id,
			category: u.category,
			field_path: u.field_path,
			speaker: u.speaker || '',
			original_text: u.original_text,
			translation_text: '',
			needs_translation: true
		})),
		...referenceRows.map((r) => ({
			unit_id: r.unit_id,
			category: r.category,
			field_path: r.field_path,
			speaker: r.speaker || '',
			original_text: r.original_text,
			translation_text: r.translation_text,
			needs_translation: false
		}))
	];
}

function failJob(job, message) {
	job.status = 'failed';
	job.error = message;
	job.finishedAt = Date.now();
}

/**
 * Start a Gemini batch translation job.
 *
 * @param {object} options
 * @param {string[]} [options.unit_ids]  - explicit unit IDs (mutually exclusive with filters)
 * @param {object}   [options.filters]   - filter object (mutually exclusive with unit_ids)
 * @param {number}   [options.limit]     - max units to select (default 40, filters only)
 * @param {boolean}  [options.dry_run]   - select and report only
 */
export async function startGeminiBatch(options = {}) {
	const { unitIds, filters, limit, dryRun } = validateOptions(options);

	pruneJobs();

	const { units, excluded } = selectUnits({ unitIds, filters, limit });

	if (!units.length) {
		return {
			ok: true,
			status: 'complete',
			dry_run: dryRun,
			selected: 0,
			...(dryRun ? { units: [] } : {}),
			excluded
		};
	}

	if (dryRun) {
		return {
			ok: true,
			status: 'complete',
			dry_run: true,
			selected: units.length,
			units: units.map((u) => ({
				unit_id: u.unit_id,
				source_file: u.source_file,
				speaker: u.speaker,
				original_text: u.original_text
			})),
			excluded
		};
	}

	if (!aiApiKey()) {
		throw withStatus('The AI provider is not configured.', 503);
	}

	const running = [...geminiJobs.values()].find((job) => job.status === 'processing');
	if (running) {
		throw withStatus('A Gemini batch is already running.', 409, { job_id: running.jobId });
	}

	if (!consumeDailyRequest().allowed) {
		throw withStatus('The daily Gemini batch limit has been reached.', 429);
	}

	const jobId = randomUUID();
	geminiJobs.set(jobId, {
		jobId,
		createdAt: Date.now(),
		finishedAt: null,
		status: 'processing',
		selected: units.length,
		excluded
	});

	// Run in background; the lock is always released in runGeminiBatch.
	runGeminiBatch(jobId, units).catch(() => {
		const job = geminiJobs.get(jobId);
		if (job && job.status === 'processing') failJob(job, 'The translation job failed.');
	});

	return {
		ok: true,
		status: 'processing',
		job_id: jobId,
		selected: units.length,
		excluded,
		dry_run: false
	};
}

/**
 * Background worker: call the configured provider, process output, save via saveBatch.
 */
async function runGeminiBatch(jobId, units) {
	const job = geminiJobs.get(jobId);
	if (!job) return;

	try {
		const model = aiModel();
		const reasoningEffort = aiReasoningEffort();
		const guidelines = loadAiGuidelines();
		const prompt = buildPrompt(guidelines, buildPromptPayload(units));

		console.info(`[gemini-batches] job=${jobId} starting targets=${units.length}`);
		const aiCall = requestAi(model, prompt, reasoningEffort);
		// A late rejection from a discarded provider call must not become unhandled.
		aiCall.catch(() => {});
		let providerTimer;
		const deadline = new Promise((resolve) => {
			providerTimer = setTimeout(() => resolve({ timedOut: true }), PROVIDER_DEADLINE_MS);
			if (typeof providerTimer?.unref === 'function') providerTimer.unref();
		});
		let aiResult;
		try {
			aiResult = await Promise.race([aiCall, deadline]);
		} finally {
			clearTimeout(providerTimer);
		}
		if (aiResult.timedOut) {
			if (job.status === 'processing') failJob(job, PROVIDER_DEADLINE_MESSAGE);
			return;
		}

		if (aiResult.failures) {
			const status = aiResult.failures.at(-1)?.status;
			const message = Number.isInteger(status)
				? `The AI provider request failed (HTTP ${status}).`
				: 'The AI provider request failed.';
			failJob(job, message);
			return;
		}

		let processed;
		try {
			processed = processAiOutput(aiResult.data, units);
		} catch {
			failJob(job, 'The AI response could not be parsed.');
			return;
		}

		const { translations, warnings } = processed;
		if (!translations.length) {
			failJob(job, 'The AI response contained no usable translations.');
			return;
		}

		const unitById = new Map(units.map((u) => [String(u.unit_id), u]));
		const lines = translations.map((t) => {
			const unit = unitById.get(String(t.unit_id));
			return {
				unit_id: t.unit_id,
				translation_text: t.translation_text,
				base_revision: unit.revision,
				base_original_text: unit.original_text
			};
		});

		const batchResult = saveBatch({ agent: AGENT_NAME, translations: lines });

		const returnedIds = new Set();
		for (const t of translations) returnedIds.add(String(t.unit_id));
		for (const w of warnings) returnedIds.add(String(w.unit_id));
		const omitted = units.map((u) => u.unit_id).filter((id) => !returnedIds.has(String(id)));

		job.model = model;
		job.batchId = batchResult.batch_id;
		job.counts = batchResult.counts;
		job.saved = batchResult.saved;
		job.unchanged = batchResult.unchanged;
		job.rejected = batchResult.rejected;
		job.omitted = omitted;
		job.warnings = warnings;
		job.status = 'complete';
		job.finishedAt = Date.now();
		console.info(`[gemini-batches] job=${jobId} complete saved=${batchResult.counts.saved}`);
	} catch {
		if (job.status === 'processing') failJob(job, 'The translation job failed.');
	} finally {
		if (job.status === 'processing') failJob(job, 'The translation job failed.');
	}
}

/**
 * Get the status/result of a Gemini batch job. Reading never deletes a job.
 */
export function getGeminiBatch(jobId) {
	if (typeof jobId !== 'string' || !jobId.trim()) bad('job_id must be a non-empty string.');
	const job = geminiJobs.get(jobId);
	if (!job || isExpired(job)) notFound('The Gemini batch job was not found.');

	const base = {
		job_id: jobId,
		status: job.status,
		created_at: new Date(job.createdAt).toISOString(),
		finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
		selected: job.selected,
		excluded: job.excluded
	};

	if (job.status === 'complete') {
		return {
			...base,
			model: job.model,
			batch_id: job.batchId,
			counts: job.counts,
			saved: job.saved,
			unchanged: job.unchanged,
			rejected: job.rejected,
			omitted: job.omitted,
			warnings: job.warnings
		};
	}
	if (job.status === 'failed') {
		return { ...base, error: job.error };
	}
	return base;
}
