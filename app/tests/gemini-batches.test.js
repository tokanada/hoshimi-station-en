import assert from 'node:assert/strict';
import { test, afterEach, mock } from 'node:test';
import { readFileSync } from 'node:fs';

// Load the server modules the same way translation-batches-api.test.js does:
// as data URLs, with every server module pointed at one in-memory database.
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const UNIT_SCHEMA = `
CREATE TABLE translation_units (
	unit_id TEXT PRIMARY KEY,
	original_text TEXT NOT NULL,
	translation_text TEXT NOT NULL DEFAULT '',
	translator_name TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'new',
	updated_at TEXT NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 0,
	source_type TEXT NOT NULL DEFAULT '',
	source_file TEXT NOT NULL DEFAULT '',
	scope_type TEXT NOT NULL DEFAULT '',
	scope_id TEXT NOT NULL DEFAULT '',
	category TEXT NOT NULL DEFAULT '',
	speaker TEXT NOT NULL DEFAULT '',
	line_no INTEGER NOT NULL DEFAULT 0,
	record_id TEXT NOT NULL DEFAULT '',
	field_path TEXT NOT NULL DEFAULT ''
);
`;

let moduleCounter = 0;

async function loadServer({ geminiStub } = {}) {
	const cacheBust = `#${++moduleCounter}`;
	const dbSource = read('../src/lib/server/db.js')
		.replace('new DatabaseSync(dbPath)', "new DatabaseSync(':memory:')")
		.replace('migrate(db);', `db.exec(${JSON.stringify(UNIT_SCHEMA)}); migrate(db);`);
	const dbUrl = dataUrl(dbSource) + cacheBust;
	const useDb = (source) => source.replaceAll("'$lib/server/db.js'", JSON.stringify(dbUrl));

	const agentNamesUrl = dataUrl(read('../src/lib/server/agent-names.js')) + cacheBust;
	const aiClientSource = read('../src/lib/server/ai-client.js')
		.replaceAll('aiFetch = fetch;', 'aiFetch = (...args) => globalThis.fetch(...args);')
		.replaceAll('aiFetch = undiciFetch;', 'aiFetch = (...args) => globalThis.fetch(...args);');
	const aiClientUrl = dataUrl(aiClientSource) + cacheBust;
	const gateUrl = dataUrl(useDb(read('../src/lib/server/gate.js'))) + cacheBust;
	const aiOutputUrl =
		dataUrl(
			read('../src/lib/server/ai-output.js').replace(
				"'$lib/server/ai-client.js'",
				JSON.stringify(aiClientUrl)
			)
		) + cacheBust;
	const batchesUrl =
		dataUrl(
			useDb(read('../src/lib/server/translation-batches.js'))
				.replace("'$lib/server/gate.js'", JSON.stringify(gateUrl))
				.replace("'$lib/server/ai-client.js'", JSON.stringify(aiClientUrl))
				.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl))
		) + cacheBust;

	let geminiUrl;
	if (geminiStub) {
		geminiUrl = dataUrl(geminiStub) + cacheBust;
	} else {
		geminiUrl =
			dataUrl(
				useDb(read('../src/lib/server/gemini-batches.js'))
					.replace("'$lib/server/ai-client.js'", JSON.stringify(aiClientUrl))
					.replace("'$lib/server/ai-output.js'", JSON.stringify(aiOutputUrl))
					.replace("'$lib/server/translation-batches.js'", JSON.stringify(batchesUrl))
			) + cacheBust;
	}
	const authUrl = dataUrl(useDb(read('../src/lib/server/codex-auth.js'))) + cacheBust;
	const routeUrl =
		dataUrl(
			useDb(read('../src/routes/api/gemini-batches/+server.js'))
				.replace("'$lib/server/codex-auth.js'", JSON.stringify(authUrl))
				.replace("'$lib/server/gemini-batches.js'", JSON.stringify(geminiUrl))
		) + cacheBust;

	const [dbMod, geminiMod, batchesMod, routeMod] = await Promise.all([
		import(dbUrl),
		geminiStub ? Promise.resolve(null) : import(geminiUrl),
		import(batchesUrl),
		import(routeUrl)
	]);
	return { dbMod, geminiMod, batchesMod, routeMod };
}

const ENV_KEYS = [
	'CODEX_API_TOKEN',
	'GEMINI_API_KEY',
	'OPENAI_API_KEY',
	'HYPER_API_KEY',
	'OPENAI_MODEL',
	'OPENAI_BASE_URL',
	'HYPER_MODEL',
	'HYPER_BASE_URL',
	'HYPER_REASONING_EFFORT',
	'OPENAI_REASONING_EFFORT',
	'AI_RPM',
	'GEMINI_BATCH_DAILY_LIMIT'
];
const originalFetch = globalThis.fetch;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv() {
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[key];
	}
}

function configureEnv({ key = 'fake-key', token = 'api-test-token', dailyLimit } = {}) {
	restoreEnv();
	process.env.AI_RPM = '0';
	delete process.env.OPENAI_API_KEY;
	delete process.env.HYPER_API_KEY;
	delete process.env.OPENAI_MODEL;
	delete process.env.OPENAI_BASE_URL;
	delete process.env.HYPER_MODEL;
	delete process.env.HYPER_BASE_URL;
	delete process.env.HYPER_REASONING_EFFORT;
	delete process.env.OPENAI_REASONING_EFFORT;
	delete process.env.GEMINI_API_KEY;
	delete process.env.GEMINI_BATCH_DAILY_LIMIT;
	delete process.env.CODEX_API_TOKEN;
	if (key !== null) process.env.GEMINI_API_KEY = key;
	if (token !== null) process.env.CODEX_API_TOKEN = token;
	if (dailyLimit !== undefined) process.env.GEMINI_BATCH_DAILY_LIMIT = String(dailyLimit);
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	restoreEnv();
});

function seedUnit(db, unitId, overrides = {}) {
	const row = {
		unit_id: unitId,
		original_text: 'こんにちは',
		translation_text: '',
		translator_name: '',
		status: 'new',
		updated_at: '2026-01-01 00:00:00',
		source_type: 'adv',
		source_file: 'story.txt',
		scope_type: 'story',
		scope_id: 'story-1',
		category: 'adv/dialogue',
		speaker: 'speaker',
		line_no: 1,
		record_id: 'rec-1',
		field_path: 'text',
		...overrides
	};
	const revision = row.revision ?? 0;
	delete row.revision;
	db.prepare(
		`INSERT INTO translation_units
		 (unit_id, original_text, translation_text, translator_name, status, updated_at,
		  source_type, source_file, scope_type, scope_id, category, speaker, line_no, record_id, field_path, revision)
		 VALUES
		 ($unit_id, $original_text, $translation_text, $translator_name, $status, $updated_at,
		  $source_type, $source_file, $scope_type, $scope_id, $category, $speaker, $line_no, $record_id, $field_path, 0)`
	).run(row);
	if (revision !== 0) {
		db.prepare('UPDATE translation_units SET revision = $revision WHERE unit_id = $unit_id').run({
			unit_id: unitId,
			revision
		});
	}
	return row;
}

function seedSuggestion(db, unitId, { accepted = false } = {}) {
	db.prepare(
		`INSERT INTO ai_suggestions
		 (unit_id, translation_text, reason, reference_unit_ids, base_revision,
		  base_original_text, base_translation_text, created_at, accepted_at, accepted_by)
		 VALUES ($unit_id, 'Suggested text', 'reason', '[]', 0,
		         'こんにちは', '', '2026-01-01 00:00:00', $accepted_at, $accepted_by)`
	).run({
		unit_id: unitId,
		accepted_at: accepted ? '2026-01-02 00:00:00' : null,
		accepted_by: accepted ? 'human' : null
	});
}

function okResponse(modelContent) {
	const content = typeof modelContent === 'string' ? modelContent : JSON.stringify(modelContent);
	const text = JSON.stringify({ choices: [{ message: { content } }] });
	return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
}

function errorResponse(status, rawBody = 'raw provider response body') {
	return { ok: false, status, headers: { get: () => null }, text: async () => rawBody };
}

function installImmediateProvider(modelContent, options = {}) {
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		if (options.status && options.status >= 400) {
			return errorResponse(options.status, options.rawBody);
		}
		return okResponse(modelContent);
	};
	return calls;
}

function installDeferredProvider() {
	let releaseGate;
	const gate = new Promise((resolve) => {
		releaseGate = resolve;
	});
	let resolveStarted;
	const started = new Promise((resolve) => {
		resolveStarted = resolve;
	});
	let outcome;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		resolveStarted();
		await gate;
		if (outcome.throwError) throw outcome.throwError;
		if (outcome.status) return errorResponse(outcome.status, outcome.rawBody);
		return okResponse(outcome.content);
	};
	return {
		calls,
		started,
		release(content) {
			outcome = { content };
			releaseGate();
		},
		releaseError(status, rawBody) {
			outcome = { status, rawBody };
			releaseGate();
		},
		releaseThrow(throwError) {
			outcome = { throwError };
			releaseGate();
		}
	};
}

async function waitForJob(getGeminiBatch, jobId, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const job = getGeminiBatch(jobId);
		if (job.status !== 'processing') return job;
		if (Date.now() > deadline) throw new Error('job did not finish in time');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function getRow(db, sql, params = {}) {
	return db.prepare(sql).get(params);
}

function usageCount(db, nickname = '[agent] gemini') {
	return (
		getRow(
			db,
			"SELECT request_count FROM ai_daily_usage WHERE nickname = $nickname AND usage_date = date('now', '+9 hours')",
			{ $nickname: nickname }
		)?.request_count ?? 0
	);
}

function apiRequest(url, { method = 'POST', body, token = 'api-test-token' } = {}) {
	const headers = {};
	if (token !== null) headers.authorization = `Bearer ${token}`;
	if (body !== undefined && typeof body !== 'string') {
		headers['content-type'] = 'application/json';
	}
	const init = { method, headers };
	if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
	return new Request(`http://localhost${url}`, init);
}

function parsePromptPayload(prompt) {
	const marker = 'Translation units JSON:\n';
	const start = prompt.indexOf(marker);
	assert.ok(start >= 0);
	const rest = prompt.slice(start + marker.length);
	const end = rest.indexOf('\n\nOutput contract:');
	assert.ok(end >= 0);
	return JSON.parse(rest.slice(0, end));
}

async function pollRoute(GET, jobId, token = 'api-test-token') {
	const deadline = Date.now() + 3000;
	for (;;) {
		const response = GET({
			request: apiRequest(`/api/gemini-batches?job_id=${encodeURIComponent(jobId)}`, {
				method: 'GET',
				token
			})
		});
		const body = await response.json();
		if (body.status !== 'processing') return { response, body };
		if (Date.now() > deadline) throw new Error('route job did not finish in time');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test('startGeminiBatch validates options strictly', async () => {
	configureEnv({ key: null });
	const { geminiMod } = await loadServer();
	const { startGeminiBatch } = geminiMod;

	const cases = [
		{},
		{ unit_ids: ['u1'], filters: { speaker: 's' } },
		{ unit_ids: [] },
		{ unit_ids: Array.from({ length: 101 }, (_, i) => `u${i}`) },
		{ unit_ids: ['u1', 'u1'] },
		{ unit_ids: ['u1', '   '] },
		{ unit_ids: [5] },
		{ filters: {} },
		{ filters: { nonsense: 'x' } },
		{ filters: { speaker: 5 } },
		{ filters: { speaker: '   ' } },
		{ unit_ids: ['u1'], limit: 1 },
		{ filters: { speaker: 's' }, limit: 0 },
		{ filters: { speaker: 's' }, limit: 101 },
		{ filters: { speaker: 's' }, limit: 1.5 },
		{ filters: { speaker: 's' }, limit: '5' },
		{ filters: { speaker: 's' }, dry_run: 'yes' },
		{ unit_ids: ['u1'], extra: true },
		{ filters: { speaker: 's' }, extra: true }
	];
	for (const options of cases) {
		await assert.rejects(
			() => startGeminiBatch(options),
			(error) => error.status === 400,
			`expected 400 for ${JSON.stringify(options)}`
		);
	}
	await assert.rejects(() => startGeminiBatch(null), (error) => error.status === 400);
	await assert.rejects(() => startGeminiBatch([]), (error) => error.status === 400);
});

test('unit_ids selection reports excluded codes and filters use strict values and limit default 40', async () => {
	configureEnv({ key: null });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch } = geminiMod;
	const db = dbMod.getDb();

	seedUnit(db, 'a', { source_file: 'a.txt' });
	seedUnit(db, 'b', { source_file: 'a.txt', translation_text: 'Existing translation' });
	seedUnit(db, 'c', { source_file: 'a.txt', translation_text: '   ' });
	seedUnit(db, 'd', { source_file: 'a.txt' });
	seedUnit(db, 'e', { source_file: 'a.txt' });
	seedSuggestion(db, 'd');
	seedSuggestion(db, 'e', { accepted: true });

	const result = await startGeminiBatch({
		unit_ids: ['a', 'b', 'd', 'e', 'missing', 'c'],
		dry_run: true
	});
	assert.equal(result.ok, true);
	assert.equal(result.status, 'complete');
	assert.equal(result.dry_run, true);
	assert.equal(result.selected, 2);
	assert.equal('job_id' in result, false);
	assert.deepEqual(
		result.units.map((u) => u.unit_id),
		['a', 'c']
	);
	assert.deepEqual(Object.keys(result.units[0]).sort(), [
		'original_text',
		'source_file',
		'speaker',
		'unit_id'
	]);
	assert.deepEqual(result.excluded, [
		{ unit_id: 'b', code: 'already_translated' },
		{ unit_id: 'd', code: 'has_suggestion' },
		{ unit_id: 'e', code: 'has_suggestion' },
		{ unit_id: 'missing', code: 'not_found' }
	]);

	// limit defaults to 40 and filtering works on the allowed fields.
	for (let i = 0; i < 45; i += 1) {
		seedUnit(db, `bulk-${i}`, {
			source_file: 'bulk.txt',
			speaker: 'bulk-speaker',
			category: 'adv/bulk',
			scope_type: 'bulk-scope',
			scope_id: 'bulk-id',
			source_type: 'bulk-type',
			line_no: i
		});
	}
	const defaultLimited = await startGeminiBatch({
		filters: { source_file: 'bulk.txt' },
		dry_run: true
	});
	assert.equal(defaultLimited.selected, 40);
	assert.equal(defaultLimited.units.length, 40);

	const explicitLimited = await startGeminiBatch({
		filters: {
			source_type: 'bulk-type',
			category: 'adv/bulk',
			speaker: 'bulk-speaker',
			scope_type: 'bulk-scope',
			scope_id: 'bulk-id',
			source_file: 'bulk.txt'
		},
		limit: 3,
		dry_run: true
	});
	assert.equal(explicitLimited.selected, 3);

	const zero = await startGeminiBatch({ unit_ids: ['missing'], dry_run: true });
	assert.equal(zero.ok, true);
	assert.equal(zero.status, 'complete');
	assert.equal(zero.selected, 0);
	assert.deepEqual(zero.units, []);
	assert.deepEqual(zero.excluded, [{ unit_id: 'missing', code: 'not_found' }]);

	// Real zero-unit runs need no key, use no allowance and return no job_id.
	delete process.env.GEMINI_API_KEY;
	const zeroReal = await startGeminiBatch({ unit_ids: ['missing'] });
	assert.equal(zeroReal.ok, true);
	assert.equal(zeroReal.status, 'complete');
	assert.equal(zeroReal.selected, 0);
	assert.equal('job_id' in zeroReal, false);
	assert.equal(usageCount(db), 0);
});

test('real run order: key 503 before lock 409 with job_id, dry run during run without key, allowance unchanged', async () => {
	configureEnv({ key: 'fake-key', dailyLimit: 1 });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'run-a', { translation_text: '', source_file: 'run.txt' });
	seedUnit(db, 'run-b', { translation_text: '', source_file: 'run.txt' });

	// No key: 503 and no allowance consumed.
	delete process.env.GEMINI_API_KEY;
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['run-a'] }),
		(error) => error.status === 503 && error.message === 'The AI provider is not configured.'
	);
	assert.equal(usageCount(db), 0);

	process.env.GEMINI_API_KEY = 'fake-key';
	const provider = installDeferredProvider();
	const started = await startGeminiBatch({ unit_ids: ['run-a'] });
	assert.equal(started.status, 'processing');
	assert.equal(started.ok, true);
	assert.ok(started.job_id);
	assert.equal(usageCount(db), 1);
	assert.equal(usageCount(db, 'gemini'), 0);

	await provider.started;

	// Key check happens before the running lock check.
	delete process.env.GEMINI_API_KEY;
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['run-b'] }),
		(error) => error.status === 503
	);
	assert.equal(usageCount(db), 1);

	// Running lock: 409 including the running job_id, checked before allowance.
	process.env.GEMINI_API_KEY = 'fake-key';
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['run-b'] }),
		(error) => error.status === 409 && error.job_id === started.job_id
	);
	assert.equal(usageCount(db), 1);

	// A dry run works without a key while a job is processing and uses no allowance.
	delete process.env.GEMINI_API_KEY;
	const dry = await startGeminiBatch({ unit_ids: ['run-b'], dry_run: true });
	assert.equal(dry.status, 'complete');
	assert.equal(dry.selected, 1);
	assert.equal('job_id' in dry, false);
	assert.equal(usageCount(db), 1);

	provider.release([{ unit_id: 'run-a', translation_text: 'Hello there' }]);
	const finished = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(finished.status, 'complete');
	assert.equal(usageCount(db), 1);
});

test('nonzero revision saves, human edit during provider call is kept, omitted reported, undo restores blanks with gemini agent', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, batchesMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const { undoBatch } = batchesMod;
	const db = dbMod.getDb();

	seedUnit(db, 'rev-unit', { revision: 5, original_text: 'こんにちは', source_file: 'rev.txt' });
	seedUnit(db, 'human-unit', { original_text: 'ありがとう', source_file: 'rev.txt' });
	seedUnit(db, 'omitted-unit', { original_text: 'さようなら', source_file: 'rev.txt' });

	const provider = installDeferredProvider();
	const started = await startGeminiBatch({
		unit_ids: ['rev-unit', 'human-unit', 'omitted-unit']
	});
	assert.equal(started.status, 'processing');
	await provider.started;

	// A person saves an edit while the provider call is still in flight.
	db.prepare(
		`UPDATE translation_units
		 SET translation_text = 'Human edit', translator_name = 'human', status = 'translated',
		     updated_at = '2026-01-03 00:00:00'
		 WHERE unit_id = 'human-unit'`
	).run();

	provider.release([
		{ unit_id: 'rev-unit', translation_text: 'Hello there' },
		{ unit_id: 'human-unit', translation_text: 'Thank you' }
	]);
	const job = await waitForJob(getGeminiBatch, started.job_id);

	assert.equal(job.status, 'complete');
	assert.equal(job.model, 'gemini-2.5-flash');
	assert.ok(job.batch_id);
	assert.deepEqual(job.counts, { saved: 1, unchanged: 0, rejected: 1 });
	assert.equal(job.saved.length, 1);
	assert.equal(job.saved[0].unit_id, 'rev-unit');
	assert.equal(job.unchanged.length, 0);
	assert.equal(job.rejected.length, 1);
	assert.equal(job.rejected[0].unit_id, 'human-unit');
	assert.equal(job.rejected[0].code, 'human_edited');
	assert.deepEqual(job.omitted, ['omitted-unit']);
	assert.deepEqual(job.warnings, []);

	const revRow = getRow(db, 'SELECT * FROM translation_units WHERE unit_id = $id', { $id: 'rev-unit' });
	assert.equal(revRow.translation_text, 'Hello there');
	assert.equal(revRow.translator_name, '[agent] gemini');
	assert.equal(revRow.revision, 6);

	const humanRow = getRow(db, 'SELECT * FROM translation_units WHERE unit_id = $id', {
		$id: 'human-unit'
	});
	assert.equal(humanRow.translation_text, 'Human edit');
	assert.equal(humanRow.translator_name, 'human');

	const batchRow = getRow(db, 'SELECT * FROM agent_batches WHERE batch_id = $id', {
		$id: job.batch_id
	});
	assert.equal(batchRow.agent, '[agent] gemini');
	assert.equal(batchRow.overwrite_human, 0);

	const undo = undoBatch(job.batch_id);
	assert.equal(undo.counts.restored, 1);
	assert.equal(undo.counts.skipped, 0);
	assert.deepEqual(undo.restored, [{ unit_id: 'rev-unit', translation_text: '' }]);
	const restored = getRow(db, 'SELECT * FROM translation_units WHERE unit_id = $id', {
		$id: 'rev-unit'
	});
	assert.equal(restored.translation_text, '');
	assert.equal(restored.translator_name, '');
	assert.equal(restored.status, 'new');
	const stillHuman = getRow(db, 'SELECT * FROM translation_units WHERE unit_id = $id', {
		$id: 'human-unit'
	});
	assert.equal(stillHuman.translation_text, 'Human edit');
});

test('provider failures, unparseable output and zero usable translations fail and release the lock', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'f1', { source_file: 'fail.txt' });
	seedUnit(db, 'f2', { source_file: 'fail.txt' });
	seedUnit(db, 'f3', { source_file: 'fail.txt' });

	// 1. Provider HTTP failure.
	installImmediateProvider([], { status: 500, rawBody: 'SECRET provider body' });
	const first = await startGeminiBatch({ unit_ids: ['f1'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.status, 'failed');
	assert.equal(firstJob.error, 'The AI provider request failed (HTTP 500).');
	assert.ok(firstJob.finished_at);
	assert.equal(JSON.stringify(firstJob).includes('SECRET'), false);
	assert.deepEqual(Object.keys(firstJob).sort(), [
		'created_at',
		'error',
		'excluded',
		'finished_at',
		'job_id',
		'selected',
		'status'
	]);

	// Lock was released: next run is allowed.
	// 2. Unparseable output.
	installImmediateProvider('not json at all');
	const second = await startGeminiBatch({ unit_ids: ['f2'] });
	assert.equal(second.status, 'processing');
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'failed');
	assert.equal(secondJob.error, 'The AI response could not be parsed.');

	// 3. Zero usable translations.
	installImmediateProvider([]);
	const third = await startGeminiBatch({ unit_ids: ['f3'] });
	assert.equal(third.status, 'processing');
	const thirdJob = await waitForJob(getGeminiBatch, third.job_id);
	assert.equal(thirdJob.status, 'failed');
	assert.equal(thirdJob.error, 'The AI response contained no usable translations.');
});

test('provider deadline fails the job after 30 minutes, releases the lock and discards a late response', async () => {
	configureEnv({ key: 'fake-key', dailyLimit: 10 });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'late-1', { source_file: 'late.txt' });
	seedUnit(db, 'late-2', { source_file: 'late.txt' });
	seedUnit(db, 'late-3', { source_file: 'late.txt' });

	const flushAsync = async () => {
		for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
	};

	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		const provider = installDeferredProvider();
		const started = await startGeminiBatch({ unit_ids: ['late-1'] });
		assert.equal(started.status, 'processing');
		await provider.started;

		mock.timers.tick(30 * 60 * 1000 - 1);
		await flushAsync();
		assert.equal(getGeminiBatch(started.job_id).status, 'processing');

		mock.timers.tick(1);
		await flushAsync();
		const failed = getGeminiBatch(started.job_id);
		assert.equal(failed.status, 'failed');
		assert.equal(failed.error, 'The AI provider did not answer within 30 minutes.');
		assert.ok(failed.finished_at);
		const failedSnapshot = JSON.stringify(failed);

		// The lock is released: a new real start is accepted while the old provider call is still pending.
		installImmediateProvider([{ unit_id: 'late-2', translation_text: 'Hello there' }]);
		const next = await startGeminiBatch({ unit_ids: ['late-2'] });
		assert.equal(next.status, 'processing');
		await flushAsync();
		assert.equal(getGeminiBatch(next.job_id).status, 'complete');

		// A response arriving after the deadline is discarded.
		provider.release([{ unit_id: 'late-1', translation_text: 'Late translation' }]);
		await flushAsync();
		assert.equal(JSON.stringify(getGeminiBatch(started.job_id)), failedSnapshot);
		const lateRow = getRow(db, 'SELECT translation_text FROM translation_units WHERE unit_id = $id', {
			$id: 'late-1'
		});
		assert.equal(lateRow.translation_text, '');

		// A late rejection must not become an unhandled rejection or change the failed job.
		const rejectProvider = installDeferredProvider();
		const rejecting = await startGeminiBatch({ unit_ids: ['late-3'] });
		assert.equal(rejecting.status, 'processing');
		await rejectProvider.started;
		mock.timers.tick(30 * 60 * 1000);
		await flushAsync();
		const rejectedJob = getGeminiBatch(rejecting.job_id);
		assert.equal(rejectedJob.status, 'failed');
		assert.equal(rejectedJob.error, 'The AI provider did not answer within 30 minutes.');
		const rejectedSnapshot = JSON.stringify(rejectedJob);
		rejectProvider.releaseThrow(new Error('late provider error'));
		await flushAsync();
		assert.equal(JSON.stringify(getGeminiBatch(rejecting.job_id)), rejectedSnapshot);
	} finally {
		mock.timers.reset();
	}
});

test('provider exception containing the configured fake key is not exposed or logged', async () => {
	const fakeKey = 'fake-secret-key-xyz-123';
	configureEnv({ key: fakeKey });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'leak-unit', { source_file: 'leak.txt' });

	const logs = [];
	const originalConsole = {
		info: console.info,
		warn: console.warn,
		error: console.error,
		log: console.log
	};
	const capture = (...args) => logs.push(args.map(String).join(' '));
	console.info = capture;
	console.warn = capture;
	console.error = capture;
	console.log = capture;
	try {
		globalThis.fetch = async () => {
			throw new Error(`provider request failed with key ${fakeKey}`);
		};
		const started = await startGeminiBatch({ unit_ids: ['leak-unit'] });
		const job = await waitForJob(getGeminiBatch, started.job_id);
		assert.equal(job.status, 'failed');
		assert.match(job.error, /^The AI provider request failed \(HTTP \d+\)\.$/);
		const serialized = JSON.stringify(job);
		assert.equal(serialized.includes(fakeKey), false);
		assert.equal(serialized.includes('authorization'), false);
		assert.equal(serialized.includes('provider request failed with key'), false);
		assert.equal(logs.join('\n').includes(fakeKey), false);
	} finally {
		console.info = originalConsole.info;
		console.warn = originalConsole.warn;
		console.error = originalConsole.error;
		console.log = originalConsole.log;
	}
});

test('daily limit uses [agent] gemini, valid GEMINI_BATCH_DAILY_LIMIT and defaults to 20 when invalid', async () => {
	configureEnv({ key: 'fake-key', dailyLimit: 1 });
	const server = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = server.geminiMod;
	const db = server.dbMod.getDb();
	seedUnit(db, 'lim-1', { source_file: 'limit.txt' });
	seedUnit(db, 'lim-2', { source_file: 'limit.txt' });

	installImmediateProvider([{ unit_id: 'lim-1', translation_text: 'Hello there' }]);
	const first = await startGeminiBatch({ unit_ids: ['lim-1'] });
	await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(usageCount(db), 1);

	installImmediateProvider([{ unit_id: 'lim-2', translation_text: 'Hello there' }]);
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['lim-2'] }),
		(error) => error.status === 429
	);
	assert.equal(usageCount(db), 1);

	// Invalid value falls back to 20: 19 used leaves room for one, then 20 refuses.
	process.env.GEMINI_BATCH_DAILY_LIMIT = 'not-a-number';
	db.prepare(
		`INSERT INTO ai_daily_usage(nickname, usage_date, request_count, updated_at)
		 VALUES ('[agent] gemini', date('now', '+9 hours'), 19, datetime('now'))
		 ON CONFLICT(nickname, usage_date) DO UPDATE SET request_count = 19`
	).run();
	seedUnit(db, 'lim-3', { source_file: 'limit.txt' });
	installImmediateProvider([{ unit_id: 'lim-2', translation_text: 'Hello there' }]);
	const second = await startGeminiBatch({ unit_ids: ['lim-2'] });
	await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(usageCount(db), 20);

	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['lim-3'] }),
		(error) => error.status === 429
	);
	assert.equal(usageCount(db), 20);
});

test('finished jobs expire 24 hours after finishing, reading does not delete, processing jobs never expire', async () => {
	configureEnv({ key: 'fake-key', dailyLimit: 100 });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'exp-1', { source_file: 'expire.txt' });
	seedUnit(db, 'exp-2', { source_file: 'expire.txt' });

	installImmediateProvider([{ unit_id: 'exp-1', translation_text: 'Hello there' }]);
	const started = await startGeminiBatch({ unit_ids: ['exp-1'] });
	const job = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(job.status, 'complete');
	const finishedMs = Date.parse(job.finished_at);

	// Reading twice does not delete the job.
	assert.equal(getGeminiBatch(started.job_id).status, 'complete');
	assert.equal(getGeminiBatch(started.job_id).status, 'complete');

	const realDateNow = Date.now;
	try {
		Date.now = () => finishedMs + 23 * 60 * 60 * 1000;
		assert.equal(getGeminiBatch(started.job_id).status, 'complete');
		Date.now = () => finishedMs + 24 * 60 * 60 * 1000 + 1000;
		assert.throws(
			() => getGeminiBatch(started.job_id),
			(error) => error.status === 404
		);
	} finally {
		Date.now = realDateNow;
	}

	// A processing job is never pruned, even after 25 hours.
	const provider = installDeferredProvider();
	const running = await startGeminiBatch({ unit_ids: ['exp-2'] });
	await provider.started;
	try {
		Date.now = () => finishedMs + 25 * 60 * 60 * 1000;
		// A start attempt prunes finished jobs but keeps the processing job.
		await assert.rejects(
			() => startGeminiBatch({ unit_ids: ['exp-2'] }),
			(error) => error.status === 409 && error.job_id === running.job_id
		);
	} finally {
		Date.now = realDateNow;
	}
	const stillRunning = getGeminiBatch(running.job_id);
	assert.equal(stillRunning.status, 'processing');
	provider.release([{ unit_id: 'exp-2', translation_text: 'Hello there' }]);
	const done = await waitForJob(getGeminiBatch, running.job_id);
	assert.equal(done.status, 'complete');
});

test('prompt payload uses ai-translate per-unit fields and up to 200 reference rows from targets source files', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();

	seedUnit(db, 'target', {
		original_text: 'こんにちは',
		source_file: 'target.txt',
		category: 'adv/dialogue',
		field_path: 'message',
		speaker: 'alice'
	});
	for (let i = 0; i < 25; i += 1) {
		seedUnit(db, `ref-${i}`, {
			original_text: `Reference ${i}`,
			translation_text: `Translated ${i}`,
			translator_name: 'human',
			status: 'translated',
			source_file: 'target.txt',
			category: 'adv/dialogue',
			field_path: 'message',
			speaker: 'bob',
			line_no: i + 2,
			record_id: `ref-rec-${i}`
		});
	}
	for (let i = 0; i < 5; i += 1) {
		seedUnit(db, `other-ref-${i}`, {
			original_text: `Other ${i}`,
			translation_text: `Other translated ${i}`,
			translator_name: 'human',
			status: 'translated',
			source_file: 'other.txt',
			line_no: i + 1,
			record_id: `other-rec-${i}`
		});
	}

	const calls = installImmediateProvider([{ unit_id: 'target', translation_text: 'Hello there' }]);
	const started = await startGeminiBatch({ unit_ids: ['target'] });
	const job = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(job.status, 'complete');
	assert.equal(calls.length, 1);

	const requestBody = JSON.parse(calls[0].init.body);
	const prompt = requestBody.messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(prompt.includes('previous_attempt'), false);
	assert.equal(prompt.includes('Previous attempt instructions'), false);

	assert.equal(payload.length, 26);
	const expectedKeys = [
		'category',
		'field_path',
		'needs_translation',
		'original_text',
		'speaker',
		'translation_text',
		'unit_id'
	];
	for (const item of payload) {
		assert.deepEqual(Object.keys(item).sort(), expectedKeys);
	}
	assert.deepEqual(payload[0], {
		unit_id: 'target',
		category: 'adv/dialogue',
		field_path: 'message',
		speaker: 'alice',
		original_text: 'こんにちは',
		translation_text: '',
		needs_translation: true
	});
	const refs = payload.slice(1);
	assert.equal(refs.length, 25);
	for (const ref of refs) {
		assert.equal(ref.needs_translation, false);
		assert.ok(ref.unit_id.startsWith('ref-'));
		assert.equal(ref.unit_id.startsWith('other-ref-'), false);
		assert.ok(ref.translation_text.startsWith('Translated '));
	}
});

test('completed job rejected lines include the submitted rejected_text', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'gate-1', { original_text: 'こんにちは', source_file: 'gate.txt' });

	installImmediateProvider([{ unit_id: 'gate-1', translation_text: 'まだ日本語' }]);
	const started = await startGeminiBatch({ unit_ids: ['gate-1'] });
	const job = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(job.status, 'complete');
	assert.equal(job.rejected.length, 1);
	assert.equal(job.rejected[0].unit_id, 'gate-1');
	assert.equal(job.rejected[0].code, 'gate_failed');
	assert.equal(typeof job.rejected[0].reason, 'string');
	assert.equal(job.rejected[0].rejected_text, 'まだ日本語');
	assert.equal('failureRecords' in job, false);
});

test('failed all-dropped job returns model, coded warnings and omitted', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'drop-empty', { original_text: 'こんにちは', source_file: 'drop.txt' });
	seedUnit(db, 'drop-placeholder', { original_text: 'Hello {name}', source_file: 'drop.txt' });
	seedUnit(db, 'drop-omitted', { original_text: 'ありがとう', source_file: 'drop.txt' });

	installImmediateProvider([
		{ unit_id: 'drop-empty', translation_text: '   ' },
		{ unit_id: 'drop-placeholder', translation_text: 'こんにちは' }
	]);
	const started = await startGeminiBatch({
		unit_ids: ['drop-empty', 'drop-placeholder', 'drop-omitted']
	});
	const job = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(job.status, 'failed');
	assert.equal(job.error, 'The AI response contained no usable translations.');
	assert.equal(job.model, 'gemini-2.5-flash');
	assert.deepEqual(job.omitted, ['drop-omitted']);
	assert.equal(job.warnings.length, 2);
	const emptyWarning = job.warnings.find((w) => w.unit_id === 'drop-empty');
	assert.equal(emptyWarning.code, 'empty');
	assert.equal(typeof emptyWarning.message, 'string');
	assert.equal('rejected_text' in emptyWarning, false);
	const placeholderWarning = job.warnings.find((w) => w.unit_id === 'drop-placeholder');
	assert.equal(placeholderWarning.code, 'missing_placeholder');
	assert.equal(placeholderWarning.rejected_text, 'こんにちは');
	assert.match(placeholderWarning.message, /missing placeholder/);
	assert.equal('failureRecords' in job, false);
});

test('rerun of a gate-rejected line sends previous_attempt and correction instructions', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-gate', { original_text: 'こんにちは', source_file: 'retry-gate.txt' });

	installImmediateProvider([{ unit_id: 'retry-gate', translation_text: 'まだ日本語' }]);
	const first = await startGeminiBatch({ unit_ids: ['retry-gate'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.rejected[0].code, 'gate_failed');
	const reason = firstJob.rejected[0].reason;

	const secondCalls = installImmediateProvider([
		{ unit_id: 'retry-gate', translation_text: 'Hello there' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['retry-gate'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	assert.equal(secondCalls.length, 1);
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.deepEqual(payload[0].previous_attempt, {
		problem: reason,
		translation_text: 'まだ日本語'
	});
	const instructionIndex = prompt.indexOf('Previous attempt instructions:');
	assert.ok(instructionIndex > prompt.indexOf('Output contract:'));
	const instructions = prompt.slice(instructionIndex);
	assert.match(instructions, /previous_attempt/);
	assert.match(instructions, /rejected earlier/i);
	assert.match(instructions, /do not return the rejected text unchanged/i);
	assert.match(instructions, /never include previous_attempt in the output/i);
});

test('rerun after all-empty failed job sends previous_attempt without translation_text', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-empty', { original_text: 'こんにちは', source_file: 'retry-empty.txt' });

	installImmediateProvider([{ unit_id: 'retry-empty', translation_text: '   ' }]);
	const first = await startGeminiBatch({ unit_ids: ['retry-empty'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.status, 'failed');
	assert.equal(firstJob.warnings[0].code, 'empty');

	const secondCalls = installImmediateProvider([
		{ unit_id: 'retry-empty', translation_text: 'Hello there' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['retry-empty'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.deepEqual(payload[0].previous_attempt, { problem: firstJob.warnings[0].message });
	assert.equal('translation_text' in payload[0].previous_attempt, false);
	assert.ok(prompt.includes('Previous attempt instructions:'));
});

test('rerun after missing placeholder sends the dropped text as previous_attempt', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-ph', { original_text: 'Hello {name}', source_file: 'retry-ph.txt' });

	installImmediateProvider([{ unit_id: 'retry-ph', translation_text: 'こんにちは' }]);
	const first = await startGeminiBatch({ unit_ids: ['retry-ph'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.status, 'failed');
	assert.equal(firstJob.warnings[0].code, 'missing_placeholder');
	assert.equal(firstJob.warnings[0].rejected_text, 'こんにちは');

	const secondCalls = installImmediateProvider([
		{ unit_id: 'retry-ph', translation_text: 'Hello {name}' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['retry-ph'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.deepEqual(payload[0].previous_attempt, {
		problem: firstJob.warnings[0].message,
		translation_text: 'こんにちは'
	});
});

test('changed original_text drops the previous failure record', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-changed', { original_text: 'こんにちは', source_file: 'retry-changed.txt' });

	installImmediateProvider([{ unit_id: 'retry-changed', translation_text: 'まだ日本語' }]);
	const first = await startGeminiBatch({ unit_ids: ['retry-changed'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.rejected[0].code, 'gate_failed');

	db.prepare('UPDATE translation_units SET original_text = $text WHERE unit_id = $id').run({
		$text: 'ありがとう',
		$id: 'retry-changed'
	});
	const secondCalls = installImmediateProvider([
		{ unit_id: 'retry-changed', translation_text: 'Thank you' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['retry-changed'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(payload[0].original_text, 'ありがとう');
	assert.equal('previous_attempt' in payload[0], false);
	assert.equal(prompt.includes('Previous attempt instructions'), false);
});

test('expired job failure record is not used on rerun', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-expired', { original_text: 'こんにちは', source_file: 'retry-expired.txt' });

	installImmediateProvider([{ unit_id: 'retry-expired', translation_text: 'まだ日本語' }]);
	const first = await startGeminiBatch({ unit_ids: ['retry-expired'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	const finishedMs = Date.parse(firstJob.finished_at);

	const realDateNow = Date.now;
	let secondCalls;
	let secondJob;
	try {
		Date.now = () => finishedMs + 24 * 60 * 60 * 1000 + 1000;
		secondCalls = installImmediateProvider([
			{ unit_id: 'retry-expired', translation_text: 'Hello there' }
		]);
		const second = await startGeminiBatch({ unit_ids: ['retry-expired'] });
		secondJob = await waitForJob(getGeminiBatch, second.job_id);
	} finally {
		Date.now = realDateNow;
	}
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal('previous_attempt' in payload[0], false);
	assert.equal(prompt.includes('Previous attempt instructions'), false);
});

test('newest of two failed jobs supplies previous_attempt', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'retry-newest', { original_text: 'こんにちは', source_file: 'retry-newest.txt' });

	const realDateNow = Date.now;
	let thirdCalls;
	let thirdJob;
	try {
		installImmediateProvider([{ unit_id: 'retry-newest', translation_text: 'だめ一' }]);
		const first = await startGeminiBatch({ unit_ids: ['retry-newest'] });
		const firstJob = await waitForJob(getGeminiBatch, first.job_id);
		const base = Date.parse(firstJob.finished_at);

		Date.now = () => base + 1000;
		installImmediateProvider([{ unit_id: 'retry-newest', translation_text: 'だめ二' }]);
		const second = await startGeminiBatch({ unit_ids: ['retry-newest'] });
		await waitForJob(getGeminiBatch, second.job_id);

		Date.now = () => base + 2000;
		thirdCalls = installImmediateProvider([
			{ unit_id: 'retry-newest', translation_text: 'Hello there' }
		]);
		const third = await startGeminiBatch({ unit_ids: ['retry-newest'] });
		thirdJob = await waitForJob(getGeminiBatch, third.job_id);
	} finally {
		Date.now = realDateNow;
	}
	assert.equal(thirdJob.status, 'complete');
	const prompt = JSON.parse(thirdCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(payload[0].previous_attempt.translation_text, 'だめ二');
});

test('duplicate unit copies map rejected_text to the exact copy and rerun uses the first text', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'dup-unit', { original_text: 'こんにちは', source_file: 'dup.txt' });

	installImmediateProvider([
		{ unit_id: 'dup-unit', translation_text: 'まだ日本語' },
		{ unit_id: 'dup-unit', translation_text: 'Hello there' }
	]);
	const first = await startGeminiBatch({ unit_ids: ['dup-unit'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.status, 'complete');
	const gateRejected = firstJob.rejected.find((item) => item.code === 'gate_failed');
	const duplicateRejected = firstJob.rejected.find((item) => item.code === 'duplicate');
	assert.equal(gateRejected.rejected_text, 'まだ日本語');
	assert.equal(duplicateRejected.rejected_text, 'Hello there');

	const secondCalls = installImmediateProvider([
		{ unit_id: 'dup-unit', translation_text: 'Hello there' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['dup-unit'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(payload[0].previous_attempt.translation_text, 'まだ日本語');
});

test('saved unit with a duplicate warning copy gets no failure record on rerun', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'warn-saved', { original_text: 'Hello {name}', source_file: 'warn-saved.txt' });

	installImmediateProvider([
		{ unit_id: 'warn-saved', translation_text: 'こんにちは' },
		{ unit_id: 'warn-saved', translation_text: 'Hello {name}' }
	]);
	const first = await startGeminiBatch({ unit_ids: ['warn-saved'] });
	const firstJob = await waitForJob(getGeminiBatch, first.job_id);
	assert.equal(firstJob.status, 'complete');
	assert.equal(firstJob.warnings.length, 1);
	assert.equal(firstJob.warnings[0].code, 'missing_placeholder');
	assert.equal(firstJob.warnings[0].rejected_text, 'こんにちは');

	db.prepare(
		`UPDATE translation_units
		 SET translation_text = '', status = 'new', translator_name = ''
		 WHERE unit_id = 'warn-saved'`
	).run();

	const secondCalls = installImmediateProvider([
		{ unit_id: 'warn-saved', translation_text: 'Hello {name}' }
	]);
	const second = await startGeminiBatch({ unit_ids: ['warn-saved'] });
	const secondJob = await waitForJob(getGeminiBatch, second.job_id);
	assert.equal(secondJob.status, 'complete');
	const prompt = JSON.parse(secondCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal('previous_attempt' in payload[0], false);
	assert.equal(prompt.includes('Previous attempt instructions'), false);
});

test('equal finished and created times prefer the later-started job for previous_attempt', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	seedUnit(db, 'tie-unit', { original_text: 'こんにちは', source_file: 'tie.txt' });

	const realDateNow = Date.now;
	const fixedNow = realDateNow();
	let thirdCalls;
	try {
		Date.now = () => fixedNow;
		installImmediateProvider([{ unit_id: 'tie-unit', translation_text: 'だめ一' }]);
		const first = await startGeminiBatch({ unit_ids: ['tie-unit'] });
		const firstJob = await waitForJob(getGeminiBatch, first.job_id);
		assert.equal(firstJob.rejected[0].code, 'gate_failed');

		installImmediateProvider([{ unit_id: 'tie-unit', translation_text: 'だめ二' }]);
		const second = await startGeminiBatch({ unit_ids: ['tie-unit'] });
		const secondJob = await waitForJob(getGeminiBatch, second.job_id);
		assert.equal(secondJob.rejected[0].code, 'gate_failed');

		Date.now = () => fixedNow + 1000;
		thirdCalls = installImmediateProvider([
			{ unit_id: 'tie-unit', translation_text: 'Hello there' }
		]);
		const third = await startGeminiBatch({ unit_ids: ['tie-unit'] });
		const thirdJob = await waitForJob(getGeminiBatch, third.job_id);
		assert.equal(thirdJob.status, 'complete');
	} finally {
		Date.now = realDateNow;
	}
	const prompt = JSON.parse(thirdCalls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(payload[0].previous_attempt.translation_text, 'だめ二');
});

test('references pick the 200 nearest translated lines deep in a file and keep file order', async () => {
	configureEnv({ key: 'fake-key' });
	const { geminiMod, dbMod } = await loadServer();
	const { startGeminiBatch, getGeminiBatch } = geminiMod;
	const db = dbMod.getDb();
	for (let i = 1; i <= 300; i += 1) {
		if (i === 150) continue;
		seedUnit(db, `big-${i}`, {
			original_text: `Line ${i}`,
			translation_text: `Translated ${i}`,
			translator_name: 'human',
			status: 'translated',
			source_file: 'big.txt',
			source_type: 'adv',
			category: 'adv/dialogue',
			record_id: 'rec',
			line_no: i,
			field_path: 'text'
		});
	}
	seedUnit(db, 'deep-target', {
		original_text: 'こんにちは',
		source_file: 'big.txt',
		source_type: 'adv',
		category: 'adv/dialogue',
		record_id: 'rec',
		line_no: 150,
		field_path: 'text'
	});

	const calls = installImmediateProvider([
		{ unit_id: 'deep-target', translation_text: 'Hello there' }
	]);
	const started = await startGeminiBatch({ unit_ids: ['deep-target'] });
	const job = await waitForJob(getGeminiBatch, started.job_id);
	assert.equal(job.status, 'complete');
	const prompt = JSON.parse(calls[0].init.body).messages[0].content;
	const payload = parsePromptPayload(prompt);
	assert.equal(payload.length, 201);
	assert.equal(payload[0].unit_id, 'deep-target');
	const refs = payload.slice(1);
	assert.equal(refs.length, 200);
	const expectedIds = [];
	for (let i = 50; i <= 149; i += 1) expectedIds.push(`big-${i}`);
	for (let i = 151; i <= 250; i += 1) expectedIds.push(`big-${i}`);
	assert.deepEqual(
		refs.map((r) => r.unit_id),
		expectedIds
	);
	assert.equal(refs.some((r) => r.unit_id === 'big-1'), false);
	assert.equal(refs.some((r) => r.unit_id === 'big-300'), false);
});

test('route enforces auth, JSON body validation, 401/400/503/409/202/200 and fixed errors', async () => {
	configureEnv({ key: 'fake-key', token: 'api-test-token' });
	const { geminiMod, dbMod, routeMod } = await loadServer();
	const { POST, GET } = routeMod;
	const db = dbMod.getDb();
	seedUnit(db, 'route-a', { source_file: 'route.txt' });
	seedUnit(db, 'route-b', { source_file: 'route.txt' });

	// 401 unauthorized (POST and GET).
	for (const request of [
		apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-a'] }, token: null }),
		apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-a'] }, token: 'wrong' }),
		apiRequest('/api/gemini-batches?job_id=x', { method: 'GET', token: 'wrong' })
	]) {
		const response = request.method === 'GET' ? GET({ request }) : await POST({ request });
		assert.equal(response.status, 401);
		assert.equal((await response.json()).error, 'unauthorized');
	}

	// 400 malformed JSON and non-object bodies.
	for (const raw of ['not json', 'null', '[]', '"text"', '5']) {
		const response = await POST({
			request: apiRequest('/api/gemini-batches', { body: raw })
		});
		assert.equal(response.status, 400);
		assert.match((await response.json()).error, /JSON/);
	}
	for (const body of [
		{ unit_ids: ['route-a'], filters: { speaker: 's' } },
		{ unit_ids: ['route-a'], extra: true },
		{ filters: {} },
		{ filters: { unknown: 'x' } }
	]) {
		const response = await POST({ request: apiRequest('/api/gemini-batches', { body }) });
		assert.equal(response.status, 400);
		const json = await response.json();
		assert.equal(typeof json.error, 'string');
		assert.equal(json.error.includes('TypeError'), false);
	}

	// 503 when provider key is not configured.
	delete process.env.GEMINI_API_KEY;
	const missingKey = await POST({
		request: apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-a'] } })
	});
	assert.equal(missingKey.status, 503);
	assert.equal((await missingKey.json()).error, 'The AI provider is not configured.');
	process.env.GEMINI_API_KEY = 'fake-key';

	// 200 dry run, no job_id.
	const dry = await POST({
		request: apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-a'], dry_run: true } })
	});
	assert.equal(dry.status, 200);
	const dryBody = await dry.json();
	assert.equal(dryBody.status, 'complete');
	assert.equal(dryBody.selected, 1);
	assert.equal('job_id' in dryBody, false);

	// 202 real run, 409 while running with job_id, 200 when polled complete.
	const provider = installDeferredProvider();
	const accepted = await POST({
		request: apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-a'] } })
	});
	assert.equal(accepted.status, 202);
	const acceptedBody = await accepted.json();
	assert.equal(acceptedBody.status, 'processing');
	assert.ok(acceptedBody.job_id);
	await provider.started;

	const conflict = await POST({
		request: apiRequest('/api/gemini-batches', { body: { unit_ids: ['route-b'] } })
	});
	assert.equal(conflict.status, 409);
	const conflictBody = await conflict.json();
	assert.equal(conflictBody.job_id, acceptedBody.job_id);

	provider.release([{ unit_id: 'route-a', translation_text: 'Hello there' }]);
	const polled = await pollRoute(GET, acceptedBody.job_id);
	assert.equal(polled.response.status, 200);
	assert.equal(polled.body.status, 'complete');
	assert.equal(polled.body.counts.saved, 1);
	assert.ok(polled.body.batch_id);

	// GET requires job_id and returns 404 for unknown jobs.
	const noJobId = GET({ request: apiRequest('/api/gemini-batches', { method: 'GET' }) });
	assert.equal(noJobId.status, 400);
	const notFound = GET({
		request: apiRequest('/api/gemini-batches?job_id=does-not-exist', { method: 'GET' })
	});
	assert.equal(notFound.status, 404);
});

test('route returns a generic 500 for unexpected errors without leaking raw exception text', async () => {
	configureEnv({ token: 'api-test-token' });
	const stub = `
		export async function startGeminiBatch() { throw new Error('secret raw detail start'); }
		export function getGeminiBatch() { throw new Error('secret raw detail get'); }
	`;
	const { routeMod } = await loadServer({ geminiStub: stub });
	const { POST, GET } = routeMod;

	const logs = [];
	const originalError = console.error;
	console.error = (...args) => logs.push(args.map(String).join(' '));
	try {
		const postResponse = await POST({
			request: apiRequest('/api/gemini-batches', { body: { unit_ids: ['u1'] } })
		});
		assert.equal(postResponse.status, 500);
		const postBody = await postResponse.json();
		assert.equal(postBody.error, 'Internal server error.');
		assert.equal(JSON.stringify(postBody).includes('secret raw detail'), false);

		const getResponse = GET({
			request: apiRequest('/api/gemini-batches?job_id=u1', { method: 'GET' })
		});
		assert.equal(getResponse.status, 500);
		const getBody = await getResponse.json();
		assert.equal(getBody.error, 'Internal server error.');
		assert.equal(JSON.stringify(getBody).includes('secret raw detail'), false);
		assert.equal(logs.join('\n').includes('secret raw detail'), false);
	} finally {
		console.error = originalError;
	}
});
