import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { readFileSync } from 'node:fs';

// Throwaway in-memory database only: never open or modify the operating translation database.
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const dbUrl = dataUrl(read('../src/lib/server/db.js')
	.replace("import { dev } from '$app/environment';", 'const dev = false;')
	.replace('new DatabaseSync(dbPath)', "new DatabaseSync(':memory:')")
	.replace('migrate(db);', `db.exec("CREATE TABLE translation_units(unit_id TEXT PRIMARY KEY, original_text TEXT NOT NULL, translation_text TEXT DEFAULT '', translator_name TEXT DEFAULT '', status TEXT DEFAULT 'new', updated_at TEXT DEFAULT '', source_type TEXT DEFAULT 'adv', source_file TEXT DEFAULT 'story.txt', scope_type TEXT DEFAULT 'story', scope_id TEXT DEFAULT 'story-1', category TEXT DEFAULT 'adv', speaker TEXT DEFAULT 'speaker', line_no INTEGER, record_id TEXT DEFAULT '', field_path TEXT DEFAULT 'text')"); migrate(db);`));
const { getDb } = await import(dbUrl);
const db = getDb();
const replaceDb = (source) => source.replace("'$lib/server/db.js'", JSON.stringify(dbUrl));
const agentNamesUrl = dataUrl(read('../src/lib/server/agent-names.js'));
const aiClientUrl = dataUrl(read('../src/lib/server/ai-client.js'));
const gateUrl = dataUrl(replaceDb(read('../src/lib/server/gate.js')));
const pinUrl = dataUrl(replaceDb(read('../src/lib/server/pin.js'))
	.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl)));
const adminUrl = dataUrl(replaceDb(read('../src/lib/server/admin.js'))
	.replace("'$lib/server/pin.js'", JSON.stringify(pinUrl)));
const batchesUrl = dataUrl(replaceDb(read('../src/lib/server/translation-batches.js'))
	.replace("'$lib/server/gate.js'", JSON.stringify(gateUrl))
	.replace("'$lib/server/ai-client.js'", JSON.stringify(aiClientUrl))
	.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl)));
const authUrl = dataUrl(replaceDb(read('../src/lib/server/codex-auth.js')));

async function endpoint(rel) {
	return (await import(dataUrl(replaceDb(read(rel))
		.replace("'$lib/server/codex-auth.js'", JSON.stringify(authUrl))
		.replace("'$lib/server/translation-batches.js'", JSON.stringify(batchesUrl))
		.replace("'$lib/server/admin.js'", JSON.stringify(adminUrl))
		.replace("'$lib/server/pin.js'", JSON.stringify(pinUrl))
		.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl))))).POST;
}
const save = await endpoint('../src/routes/api/translation-batches/+server.js');
const undo = await endpoint('../src/routes/api/translation-batches/undo/+server.js');
const user = await endpoint('../src/routes/api/user/+server.js');

const priorToken = process.env.CODEX_API_TOKEN;
process.env.CODEX_API_TOKEN = 'api-test-secret';
after(() => {
	db.close();
	if (priorToken === undefined) delete process.env.CODEX_API_TOKEN;
	else process.env.CODEX_API_TOKEN = priorToken;
});

function post(handler, body, token = 'api-test-secret') {
	const url = new URL('http://localhost/api');
	return handler({ request: new Request(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body }) });
}
const rawJson = (value) => JSON.stringify(value);
const unitRow = (unitId) => db.prepare('SELECT * FROM translation_units WHERE unit_id = ?').get(unitId);

// Made-up blank units that pass the quality gate once translated.
const seedUnit = db.prepare(`INSERT INTO translation_units (unit_id, original_text) VALUES (?, ?)`);
seedUnit.run('api-batch-a', 'こんにちは');
seedUnit.run('api-batch-b', 'さようなら');

test('save and undo require configured token before touching data', async () => {
	delete process.env.CODEX_API_TOKEN;
	assert.equal((await post(save, rawJson({ agent: 'tester', translations: [] }))).status, 503);
	assert.equal((await post(undo, rawJson({ batch_id: 'whatever' }))).status, 503);
	process.env.CODEX_API_TOKEN = 'api-test-secret';
	assert.equal((await post(save, rawJson({ agent: 'tester', translations: [] }), '')).status, 401);
	assert.equal((await post(undo, rawJson({ batch_id: 'whatever' }), 'wrong-secret-xyz')).status, 401);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batches').get().n, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batch_lines').get().n, 0);
});

test('save rejects malformed bodies and malformed batches with 400', async () => {
	assert.deepEqual(await (await post(save, 'not json')).json(), { error: 'A JSON body is required.' });
	assert.equal((await post(save, 'not json')).status, 400);
	for (const body of ['null', '[]', '"string"', '42']) {
		const response = await post(save, body);
		assert.equal(response.status, 400, body);
		assert.deepEqual(await response.json(), { error: 'A JSON object body is required.' });
	}
	// Valid JSON object that saveBatch itself rejects: empty translations array.
	const rejected = await post(save, rawJson({ agent: 'tester', translations: [] }));
	assert.equal(rejected.status, 400);
	assert.ok((await rejected.json()).error);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batches').get().n, 0);
});

test('save stores a valid batch, updates the unit and sets no-store', async () => {
	const response = await post(save, rawJson({ agent: 'tester', translations: [
		{ unit_id: 'api-batch-a', translation_text: 'Hello there.', base_revision: 0, base_original_text: 'こんにちは' },
		{ unit_id: 'api-batch-b', translation_text: 'Goodbye now.', base_revision: 0, base_original_text: 'さようなら' }
	] }));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	const result = await response.json();
	assert.ok(result.batch_id);
	assert.equal(result.counts.saved, 2);
	assert.equal(unitRow('api-batch-a').translation_text, 'Hello there.');
	assert.equal(unitRow('api-batch-b').translator_name, '[agent] tester');
	assert.equal(unitRow('api-batch-a').status, 'translated');

	const undoResponse = await post(undo, rawJson({ batch_id: result.batch_id }));
	assert.equal(undoResponse.status, 200);
	assert.equal(undoResponse.headers.get('cache-control'), 'no-store');
	const undone = await undoResponse.json();
	assert.equal(undone.counts.restored, 2);
	assert.equal(unitRow('api-batch-a').translation_text, '');
	assert.equal(unitRow('api-batch-b').translation_text, '');
});

test('undo validates its body, batch id and batch existence', async () => {
	// Invalid JSON and non-object bodies.
	const badJson = await post(undo, 'not json');
	assert.equal(badJson.status, 400);
	assert.deepEqual(await badJson.json(), { error: 'A JSON body is required.' });
	const nullBody = await post(undo, 'null');
	assert.equal(nullBody.status, 400);
	assert.deepEqual(await nullBody.json(), { error: 'A JSON object body is required.' });
	// Missing or invalid batch_id -> 400.
	for (const body of [{}, { batch_id: '' }, { batch_id: 5 }, { batch_id: [] }]) {
		const response = await post(undo, rawJson(body));
		assert.equal(response.status, 400, JSON.stringify(body));
		assert.ok((await response.json()).error);
	}
	// Unknown batch_id -> 404.
	const missing = await post(undo, rawJson({ batch_id: 'no-such-batch' }));
	assert.equal(missing.status, 404);
	assert.ok((await missing.json()).error);
});

test('save rejects requests whose serialized size exceeds the byte cap', async () => {
	db.prepare('INSERT INTO translation_units (unit_id, original_text) VALUES (?, ?)').run('api-big-0', 'こんにちは');
	// 100 lines each over 22 KB serialized: well past the 400 KiB cap, still under
	// 100 lines and within the 20,000-character per-line limit, so only the byte cap fires.
	const bigText = 'a\n'.repeat(7500); // 15,000 characters, no normalization (source has no line breaks)
	assert.ok(Buffer.byteLength(JSON.stringify(bigText), 'utf8') > 20000);
	const oversized = { agent: 'tester', translations: Array.from({ length: 100 }, (_, i) => ({
		unit_id: `api-big-${i}`, translation_text: bigText, base_revision: 0, base_original_text: 'こんにちは'
	})) };
	assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > 400 * 1024, 'fixture must serialize over the cap');
	const batchesBefore = db.prepare('SELECT COUNT(*) AS n FROM agent_batches').get().n;
	const response = await post(save, rawJson(oversized));
	assert.equal(response.status, 400);
	const body = await response.json();
	assert.match(body.error, /too large/i);
	assert.match(body.error, new RegExp(`${400 * 1024}`));
	// Nothing was written: the cap rejects the whole request before any line is touched.
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batches').get().n, batchesBefore);
	assert.equal(unitRow('api-big-0').translation_text, '');

	// A request under the cap is accepted (regression guard for the cap itself).
	const small = await post(save, rawJson({ agent: 'tester', translations: [
		{ unit_id: 'api-big-0', translation_text: 'Under the cap.', base_revision: 0, base_original_text: 'こんにちは' }
	] }));
	assert.equal(small.status, 200);
	const saved = await small.json();
	await post(undo, rawJson({ batch_id: saved.batch_id }));
	assert.equal(unitRow('api-big-0').translation_text, '');
});