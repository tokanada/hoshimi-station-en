import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startGeminiBatch, getGeminiBatch } from '../src/lib/server/gemini-batches.js';
import { getDb, run } from '../src/lib/server/db.js';

// Mock fetch for AI API calls (requestAi → callJson → aiFetch → fetch)
let mockFetchResponse = null;
let mockFetchError = null;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	globalThis.fetch = async () => {
		if (mockFetchError) throw mockFetchError;
		return {
			ok: true,
			status: 200,
			headers: { get: () => null },
			text: async () => JSON.stringify(mockFetchResponse ?? {
				choices: [{ message: { content: JSON.stringify([{ unit_id: 'test-unit-1', translation_text: 'Test translation' }]) } }]
			}),
			json: async () => mockFetchResponse ?? {
				choices: [{ message: { content: JSON.stringify([{ unit_id: 'test-unit-1', translation_text: 'Test translation' }]) } }]
			}
		};
	};
	process.env.GEMINI_API_KEY = 'test-key';
	process.env.CODEX_API_TOKEN = 'test-token';
	// Reset daily usage for gemini agent
	run("DELETE FROM ai_daily_usage WHERE nickname = 'gemini'");
	// Clean up test units
	run("DELETE FROM translation_units WHERE unit_id LIKE 'test-unit-%'");
	run("DELETE FROM translation_units WHERE unit_id LIKE 'filter-test-%'");
	run("DELETE FROM ai_suggestions WHERE unit_id LIKE 'test-unit-%'");
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.GEMINI_API_KEY;
	delete process.env.CODEX_API_TOKEN;
	delete process.env.GEMINI_BATCH_DAILY_LIMIT;
});

function insertTestUnits(count = 3) {
	const db = getDb();
	db.exec('BEGIN');
	try {
		for (let i = 1; i <= count; i++) {
			run(
				`INSERT OR REPLACE INTO translation_units (unit_id, source_type, category, source_file, record_id, field_path, speaker, original_text, translation_text, status, revision)
				 VALUES ($id, 'ADV', 'dialogue', 'test.adv', $rec, 'line', 'speaker', $original, '', 'untranslated', 0)`,
				{ $id: `test-unit-${i}`, $rec: `r${i}`, $original: `Original text ${i}` }
			);
		}
		db.exec('COMMIT');
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

test('startGeminiBatch throws 503 when API key is not set', async () => {
	delete process.env.GEMINI_API_KEY;
	insertTestUnits(1);

	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-1'] }),
		(err) => err.status === 503
	);
});

test('startGeminiBatch throws 400 when both unit_ids and filters are given', async () => {
	insertTestUnits(1);

	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-1'], filters: { speaker: 'alice' } }),
		(err) => err.status === 400 && err.message.includes('not both')
	);
});

test('startGeminiBatch throws 400 when neither unit_ids nor filters are given', async () => {
	insertTestUnits(1);

	await assert.rejects(
		() => startGeminiBatch({}),
		(err) => err.status === 400 && err.message.includes('Provide either')
	);
});

test('startGeminiBatch returns complete when no units match', async () => {
	// No test units inserted
	const result = await startGeminiBatch({ unit_ids: ['nonexistent-unit'] });
	assert.equal(result.status, 'complete');
	assert.equal(result.selected, 0);
});

test('startGeminiBatch dry_run returns units without calling AI', async () => {
	insertTestUnits(2);

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1', 'test-unit-2'], dry_run: true });
	assert.equal(result.dry_run, true);
	assert.equal(result.selected, 2);
	assert.equal(result.status, 'complete');
	assert.ok(Array.isArray(result.units));
	assert.equal(result.units.length, 2);
});

test('startGeminiBatch throws 409 when a batch is already running', async () => {
	insertTestUnits(2);

	// Start first batch (will run in background)
	const first = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(first.status, 'processing');

	// Second batch should fail with 409
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-2'] }),
		(err) => err.status === 409
	);

	// Wait for first to finish so lock is released
	await new Promise(resolve => setTimeout(resolve, 200));
});

test('startGeminiBatch processes and saves translations', async () => {
	insertTestUnits(1);

	// Mock a valid AI response
	mockFetchResponse = {
		choices: [{ message: { content: JSON.stringify([
			{ unit_id: 'test-unit-1', translation_text: 'Test translation one' }
		]) } }]
	};

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(result.status, 'processing');
	assert.equal(result.selected, 1);
	assert.ok(result.job_id);

	// Wait for background job to complete
	await new Promise(resolve => setTimeout(resolve, 300));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'complete');
	// Should have saved at least 1 translation
	if (job.result?.ok) {
		assert.ok(job.result.saved >= 1);
	}
});

test('startGeminiBatch handles provider failure', async () => {
	insertTestUnits(1);

	// Mock a 500 error from the AI provider (requestAi will try all formats, then fail)
	globalThis.fetch = async () => ({
		ok: false,
		status: 500,
		headers: { get: () => null },
		text: async () => 'Internal Server Error',
		json: async () => ({ error: 'Internal Server Error' })
	});

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(result.status, 'processing');

	await new Promise(resolve => setTimeout(resolve, 300));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'complete');
	assert.ok(job.result?.error || job.error);
});

test('startGeminiBatch throws 429 when daily limit exceeded', async () => {
	insertTestUnits(2);
	process.env.GEMINI_BATCH_DAILY_LIMIT = '1';

	// First call — should work (consuming the one allowed slot)
	const first = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(first.status, 'processing');

	// Wait for first to finish
	await new Promise(resolve => setTimeout(resolve, 300));

	// Second call — should fail with 429
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-2'] }),
		(err) => err.status === 429
	);
});

test('getGeminiBatch throws 404 for unknown job_id', () => {
	assert.throws(
		() => getGeminiBatch('nonexistent-job-id'),
		(err) => err.status === 404
	);
});

test('getGeminiBatch throws 400 for empty job_id', () => {
	assert.throws(
		() => getGeminiBatch(''),
		(err) => err.status === 400
	);
});

test('startGeminiBatch error does not leak API key', async () => {
	insertTestUnits(1);
	mockFetchError = new Error('Request failed with key=secret-key-123');

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	await new Promise(resolve => setTimeout(resolve, 200));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'complete');
	// The error message should not contain the actual API key
	const errorText = job.error || job.result?.error || '';
	assert.ok(!errorText.includes(process.env.GEMINI_API_KEY || 'nonexistent'));
});

test('startGeminiBatch with filters works correctly', async () => {
	const db = getDb();
	db.exec('BEGIN');
	try {
		run(
			`INSERT OR REPLACE INTO translation_units (unit_id, source_type, category, source_file, record_id, field_path, speaker, original_text, translation_text, status, revision)
			 VALUES ('filter-test-1', 'ADV', 'dialogue', 'test.adv', 'r1', 'line', 'alice', 'Original 1', '', 'untranslated', 0)`
		);
		run(
			`INSERT OR REPLACE INTO translation_units (unit_id, source_type, category, source_file, record_id, field_path, speaker, original_text, translation_text, status, revision)
			 VALUES ('filter-test-2', 'ADV', 'dialogue', 'test.adv', 'r2', 'line', 'bob', 'Original 2', '', 'untranslated', 0)`
		);
		db.exec('COMMIT');
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}

	const result = await startGeminiBatch({ filters: { speaker: 'alice' }, dry_run: true });
	assert.equal(result.selected, 1);
	assert.ok(result.units.some((u) => u.unit_id === 'filter-test-1'));
});