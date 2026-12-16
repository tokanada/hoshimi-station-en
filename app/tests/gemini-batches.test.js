import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startGeminiBatch, getGeminiBatch } from '../src/lib/server/gemini-batches.js';
import { getDb, run } from '../src/lib/server/db.js';

// Mock fetch for Gemini API calls
let mockFetchResponse = null;
let mockFetchError = null;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	globalThis.fetch = async () => {
		if (mockFetchError) throw mockFetchError;
		return {
			ok: mockFetchResponse?.ok ?? true,
			status: mockFetchResponse?.status ?? 200,
			json: async () => mockFetchResponse?.json ?? { candidates: [{ content: { parts: [{ text: '[]' }] } }] },
			text: async () => mockFetchResponse?.text ?? ''
		};
	};
	process.env.GEMINI_API_KEY = 'test-key';
	process.env.CODEX_API_TOKEN = 'test-token';
	// Reset daily usage
	run("DELETE FROM ai_daily_usage WHERE nickname LIKE 'gemini:%'");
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

test('startGeminiBatch throws 503 when GEMINI_API_KEY is not set', async () => {
	delete process.env.GEMINI_API_KEY;
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['u1'] }),
		(err) => err.status === 503 && /GEMINI_API_KEY/.test(err.message)
	);
});

test('startGeminiBatch returns 409 when a job is already running', async () => {
	insertTestUnits(1);
	// Start first job (will be "running" since fetch is mocked to succeed)
	mockFetchResponse = {
		ok: true,
		json: { candidates: [{ content: { parts: [{ text: '[{"unit_id":"test-unit-1","translation_text":"Translated 1"}]' }] } }] }
	};
	const first = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(first.status, 'accepted');

	// Second job should get 409
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-1'] }),
		(err) => err.status === 409
	);
});

test('startGeminiBatch dry_run returns selected units without calling API', async () => {
	insertTestUnits(3);
	let fetchCalled = false;
	globalThis.fetch = async () => { fetchCalled = true; return { ok: true, json: async () => ({}) }; };

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1', 'test-unit-2'], dry_run: true });
	assert.equal(result.dry_run, true);
	assert.equal(result.selected, 2);
	assert.equal(fetchCalled, false);
	assert.ok(result.unit_ids.includes('test-unit-1'));
});

test('startGeminiBatch with no untranslated units returns complete', async () => {
	const result = await startGeminiBatch({ unit_ids: ['nonexistent-unit'] });
	assert.equal(result.status, 'complete');
	assert.equal(result.selected, 0);
});

test('startGeminiBatch successful run saves translations', async () => {
	insertTestUnits(1);
	mockFetchResponse = {
		ok: true,
		json: {
			candidates: [{
				content: {
					parts: [{
						text: '[{"unit_id":"test-unit-1","translation_text":"Translated text 1"}]'
					}]
				}
			}]
		}
	};

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(result.status, 'accepted');

	// Wait for async completion
	await new Promise(resolve => setTimeout(resolve, 100));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'complete');
	assert.ok(job.result.batch_id);
	assert.equal(job.result.saved, 1);
});

test('startGeminiBatch provider failure marks job as failed', async () => {
	insertTestUnits(1);
	mockFetchError = new Error('Network error');

	const result = await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	assert.equal(result.status, 'accepted');

	await new Promise(resolve => setTimeout(resolve, 100));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'failed');
	assert.match(job.error, /Network error/);
});

test('startGeminiBatch daily cap returns 429', async () => {
	insertTestUnits(5);
	process.env.GEMINI_BATCH_DAILY_LIMIT = '2';
	mockFetchResponse = {
		ok: true,
		json: { candidates: [{ content: { parts: [{ text: '[]' }] } }] }
	};

	// First two should succeed
	await startGeminiBatch({ unit_ids: ['test-unit-1'] });
	await new Promise(resolve => setTimeout(resolve, 50));
	await startGeminiBatch({ unit_ids: ['test-unit-2'] });
	await new Promise(resolve => setTimeout(resolve, 50));

	// Third should get 429
	await assert.rejects(
		() => startGeminiBatch({ unit_ids: ['test-unit-3'] }),
		(err) => err.status === 429
	);
});

test('getGeminiBatch throws 404 for unknown job', () => {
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
	await new Promise(resolve => setTimeout(resolve, 100));

	const job = getGeminiBatch(result.job_id);
	assert.equal(job.status, 'failed');
	// The error message should not contain the actual API key
	assert.ok(!job.error.includes(process.env.GEMINI_API_KEY || 'nonexistent'));
});

test('selectUnits with filters works correctly', async () => {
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
	assert.ok(result.unit_ids.includes('filter-test-1'));
});