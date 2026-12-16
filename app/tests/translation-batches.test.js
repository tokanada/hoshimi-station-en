import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Throwaway databases only: never open or modify the operating translation database.
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const UNIT_SCHEMA = `CREATE TABLE translation_units (
	unit_id TEXT PRIMARY KEY,
	original_text TEXT NOT NULL DEFAULT '',
	translation_text TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'new',
	translator_name TEXT NOT NULL DEFAULT '',
	scope_type TEXT NOT NULL DEFAULT 'category',
	scope_id TEXT NOT NULL DEFAULT '',
	source_type TEXT NOT NULL DEFAULT 'localization',
	source_file TEXT NOT NULL DEFAULT 'story.txt',
	field_path TEXT NOT NULL DEFAULT 'text',
	category TEXT NOT NULL DEFAULT 'story',
	speaker TEXT NOT NULL DEFAULT '',
	line_no INTEGER,
	record_id TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL DEFAULT ''
)`;

/** In-memory database plus the library modules bound to it. */
let inMemoryLoad = 0;
async function loadInMemory() {
	// Each load needs its own module instance: identical data URLs are cached,
	// which would share one in-memory database between tests.
	const cacheBust = `#${++inMemoryLoad}`;
	const dbUrl = dataUrl(read('../src/lib/server/db.js')
		.replace('migrate(db);', `db.exec(${JSON.stringify(UNIT_SCHEMA)}); migrate(db);`)
		.replace('new DatabaseSync(dbPath)', "new DatabaseSync(':memory:')")) + cacheBust;
	const agentNamesUrl = dataUrl(read('../src/lib/server/agent-names.js')) + cacheBust;
	const aiClientUrl = dataUrl(read('../src/lib/server/ai-client.js')) + cacheBust;
	const gateUrl = dataUrl(read('../src/lib/server/gate.js')
		.replace("'$lib/server/db.js'", JSON.stringify(dbUrl))) + cacheBust;
	const batchesUrl = dataUrl(read('../src/lib/server/translation-batches.js')
		.replace("'$lib/server/db.js'", JSON.stringify(dbUrl))
		.replace("'$lib/server/gate.js'", JSON.stringify(gateUrl))
		.replace("'$lib/server/ai-client.js'", JSON.stringify(aiClientUrl))
		.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl))) + cacheBust;
	const dbMod = await import(dbUrl);
	const mod = await import(batchesUrl);
	return { dbUrl, batchesUrl, agentNamesUrl, ...dbMod, ...mod };
}

/** Minimal unit seed: passes the quality gate when needed. */
function seedUnit(db, unitId, overrides = {}) {
	const row = {
		unit_id: unitId,
		original_text: 'こんにちは',
		translation_text: '',
		status: 'new',
		translator_name: '',
		updated_at: '2026-01-01 00:00:00',
		...overrides
	};
	db.prepare(`INSERT INTO translation_units
		(unit_id, original_text, translation_text, status, translator_name, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)`).run(row.unit_id, row.original_text, row.translation_text, row.status, row.translator_name, row.updated_at);
	return row;
}

const unitRow = (db, unitId) => db.prepare('SELECT * FROM translation_units WHERE unit_id = ?').get(unitId);

test('agentCredit accepts short clean names and rejects everything else', async () => {
	const { agentCredit } = await import(dataUrl(read('../src/lib/server/agent-names.js')));
	assert.equal(agentCredit('Atlas'), '[agent] Atlas');
	assert.equal(agentCredit('a'), '[agent] a');
	assert.equal(agentCredit('a'.repeat(16)), '[agent] ' + 'a'.repeat(16));
	assert.equal(agentCredit('Batch-Runner_2.0'), '[agent] Batch-Runner_2.0');
	assert.equal(agentCredit('a'.repeat(17)), null);
	assert.equal(agentCredit('Trailing '), null);
	assert.equal(agentCredit(''), null);
	assert.equal(agentCredit('   '), null);
	assert.equal(agentCredit('-leading dash'), null);
	assert.equal(agentCredit('bad!name'), null);
	assert.equal(agentCredit(undefined), null);
	assert.equal(agentCredit(42), null);
});

test('isMachineName is true only for system-written names', async () => {
	const { isMachineName } = await import(dataUrl(read('../src/lib/server/agent-names.js')));
	assert.equal(isMachineName('[agent] Atlas'), true);
	assert.equal(isMachineName('[BOT] nightly'), true);
	assert.equal(isMachineName('ai-draft'), true);
	assert.equal(isMachineName('human'), false);
	assert.equal(isMachineName(''), false);
	assert.equal(isMachineName('[import] v1.2'), false);
	assert.equal(isMachineName('[seed] demo'), false);
	assert.equal(isMachineName('AI-draft'), false);
	assert.equal(isMachineName(null), false);
});

test('isReservedNickname matches machine prefixes case-insensitively', async () => {
	const { isReservedNickname } = await import(dataUrl(read('../src/lib/server/agent-names.js')));
	assert.equal(isReservedNickname('[agent] Atlas'), true);
	assert.equal(isReservedNickname('  [AGENT] atlas  '), true);
	assert.equal(isReservedNickname('[bot] helper'), true);
	assert.equal(isReservedNickname(' AI-DRAFT '), true);
	assert.equal(isReservedNickname('human'), false);
	assert.equal(isReservedNickname('[agents] plural'), false);
	assert.equal(isReservedNickname('[import] v1.2'), false);
	assert.equal(isReservedNickname(''), false);
});

test('mixed batch saves, keeps unchanged and rejects with one code per case', async () => {
	const { getDb, saveBatch, listBatches } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	seedUnit(db, 'already', { translation_text: 'Hello there', translator_name: 'human', status: 'translated', updated_at: '2026-01-02 00:00:00' });
	seedUnit(db, 'human-line', { translation_text: 'A person wrote this', translator_name: 'yuki', status: 'translated', updated_at: '2026-01-03 00:00:00' });
	seedUnit(db, 'imported-line', { translation_text: 'Imported words', translator_name: '[import] v1.2', status: 'translated', updated_at: '2026-01-04 00:00:00' });
	seedUnit(db, 'nameless', { translation_text: 'No credit given', translator_name: '', status: 'translated', updated_at: '2026-01-05 00:00:00' });
	const result = saveBatch({
		agent: 'atlas',
		translations: [
			{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' },
			{ unit_id: 'already', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' },
			{ unit_id: 'human-line', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Replaced by machine' },
			{ unit_id: 'imported-line', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Replaced by machine' },
			{ unit_id: 'nameless', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Replaced by machine' },
			{ unit_id: 'missing-unit', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello' }
		]
	});
	assert.equal(result.batch_id !== null, true);
	assert.deepEqual(result.counts, { saved: 1, unchanged: 1, rejected: 4 });
	const codes = Object.fromEntries(result.rejected.map((r) => [r.unit_id, r.code]));
	assert.deepEqual(codes, { 'human-line': 'human_edited', 'imported-line': 'human_edited', nameless: 'human_edited', 'missing-unit': 'not_found' });
	const saved = unitRow(db, 'fresh');
	assert.equal(saved.translation_text, 'Hello there');
	assert.equal(saved.translator_name, '[agent] atlas');
	assert.equal(saved.status, 'translated');
});

test('a duplicate unit_id in one batch saves once and rejects the later line', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'twice');
	const result = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'twice', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'First words' },
		{ unit_id: 'twice', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Second words' }
	] });
	assert.equal(result.counts.saved, 1);
	assert.equal(result.counts.rejected, 1);
	assert.equal(result.rejected[0].code, 'duplicate');
	assert.equal(unitRow(db, 'twice').translation_text, 'First words');
});

test('retry of an identical batch returns unchanged and no batch id', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	const first = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	assert.equal(first.counts.saved, 1);
	const retry = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 1, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	assert.equal(retry.batch_id, null);
	assert.deepEqual(retry.counts, { saved: 0, unchanged: 1, rejected: 0 });
	const batchRows = db.prepare('SELECT COUNT(*) AS count FROM agent_batches').get();
	assert.equal(batchRows.count, 1);
});

test('empty, gate_failed, stale base_original_text, stale revision and machine-line stale cases', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'blank');
	seedUnit(db, 'gated', { translation_text: 'Hello there', translator_name: '[agent] atlas' });
	seedUnit(db, 'changed-source');
	seedUnit(db, 'bumped');
	db.prepare("UPDATE translation_units SET revision = 5 WHERE unit_id = 'bumped'").run();
	seedUnit(db, 'machine', { translation_text: 'Draft line', translator_name: '[agent] atlas' });
	const result = saveBatch({
		agent: 'atlas',
		translations: [
			{ unit_id: 'blank', base_revision: 0, base_original_text: 'こんにちは', translation_text: '   \n  ' },
			{ unit_id: 'gated', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'やあ！', base_translation_text: 'Hello there' },
			{ unit_id: 'changed-source', base_revision: 0, base_original_text: 'older source', translation_text: 'Hello there' },
			{ unit_id: 'bumped', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' },
			{ unit_id: 'machine', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Replaced draft' }
		]
	});
	assert.equal(result.saved.length, 0);
	assert.deepEqual(result.rejected.map((entry) => entry.code), ['empty', 'gate_failed', 'stale', 'stale', 'stale']);
	// The machine-line stale case names its missing base_translation_text.
	assert.match(result.rejected[4].reason, /base_translation_text/);
	// Each rejection message is descriptive.
	assert.match(result.rejected[0].reason, /blank/);
	assert.match(result.rejected[4].reason, /base_translation_text/);
	// Nothing was written.
	assert.equal(db.prepare("SELECT translation_text FROM translation_units WHERE unit_id = 'machine'").get().translation_text, 'Draft line');
});

test('a saved line carries gate warnings and a pending_suggestion flag', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	// No human translation, so the machine-line rule allows the save; the source is
	// very short while the translation is long enough to trip the gate's length warning.
	seedUnit(db, 'yes');
	db.prepare("INSERT INTO ai_suggestions (unit_id, translation_text, base_revision, base_original_text, base_translation_text, reason, created_at) VALUES ('yes', 'Draft suggestion', 0, 'こんにちは', '', 'machine draft', '2026-01-01 00:00:00')").run();
	const long = 'Yes. ' + 'It really is a rather long line of English that stretches on for a good while, far longer than the source. ';
	const result = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'yes', base_revision: 0, base_original_text: 'こんにちは', translation_text: long }
	] });
	assert.equal(result.saved.length, 1);
	assert.equal(Array.isArray(result.saved[0].warnings), true);
	assert.ok(result.saved[0].warnings.length > 0, JSON.stringify(result.saved[0].warnings));
	// The unit's own unaccepted ai_suggestions row marks the saved line as pending.
	assert.equal(result.saved[0].pending_suggestion, true);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_suggestions WHERE unit_id = ? AND accepted_at IS NULL').get('yes').n, 1);
});

test('line breaks are normalized to the source layout when saving', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	// Source with a literal backslash-n: real newlines in the translation become \n.
	seedUnit(db, 'literal', { original_text: 'first\\nsecond' });
	const literal = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'literal', base_revision: 0, base_original_text: 'first\\nsecond', translation_text: 'First\nSecond' }
	] });
	assert.equal(literal.saved.length, 1);
	assert.equal(literal.saved[0].translation_text, 'First\\nSecond');
	// Source with a real newline: a literal \n in the translation becomes a real newline.
	seedUnit(db, 'real', { original_text: 'first\nsecond' });
	const real = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'real', base_revision: 0, base_original_text: 'first\nsecond', translation_text: 'First\\nSecond' }
	] });
	assert.equal(real.saved.length, 1);
	assert.equal(real.saved[0].translation_text, 'First\nSecond');
	assert.equal(db.prepare('SELECT translation_text FROM translation_units WHERE unit_id = ?').get('real').translation_text, 'First\nSecond');
});

test('a request serialized over the byte cap is refused whole', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'big-0');
	// 21 lines × 20,000 ASCII characters: each line is within the per-line limit and the
	// batch is within the 100-line limit, but the canonical request serializes past 400 KiB.
	const bigText = 'a'.repeat(20000);
	const translations = Array.from({ length: 21 }, (_, i) => ({
		unit_id: `big-${i}`, base_revision: 0, base_original_text: 'こんにちは', translation_text: bigText
	}));
	const canonical = Buffer.byteLength(JSON.stringify({ agent: 'atlas', translations, overwrite_human: false }), 'utf8');
	assert.ok(canonical > 400 * 1024, `fixture must exceed the cap: ${canonical}`);
	assert.throws(() => saveBatch({ agent: 'atlas', translations, overwrite_human: false }), (error) => {
		assert.equal(error.status, 400);
		assert.match(error.message, /too large/);
		assert.match(error.message, /limit/);
		return true;
	});
	// Nothing was written: the cap rejects the whole request before any line is processed.
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM translation_units').get().n, 1);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batches').get().n, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_batch_lines').get().n, 0);
});

test('normalized text over the length limit is rejected too_long before saving', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	// Source has a literal \n, so each real newline normalizes to two characters:
	// 7,500 × "a\n" is 15,000 raw characters but 22,500 after normalization.
	seedUnit(db, 'too-long', { original_text: 'first\\nsecond' });
	const result = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'too-long', base_revision: 0, base_original_text: 'first\\nsecond', translation_text: 'a\n'.repeat(7500) }
	] });
	assert.equal(result.saved.length, 0);
	assert.equal(result.unchanged.length, 0);
	assert.equal(result.rejected.length, 1);
	assert.equal(result.rejected[0].code, 'too_long');
	assert.match(result.rejected[0].reason, /22500 characters/);
	// The unit is untouched.
	assert.equal(db.prepare('SELECT translation_text FROM translation_units WHERE unit_id = ?').get('too-long').translation_text, '');
});

test('human, imported and uncredited lines are protected without the flag', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'person', { translation_text: 'Person work', translator_name: 'yuki', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	seedUnit(db, 'import', { translation_text: 'Imported work', translator_name: '[import] v1.2', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	seedUnit(db, 'nameless', { translation_text: 'Unknown credit', translator_name: '', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	const result = saveBatch({
		agent: 'atlas',
		translations: [
			{ unit_id: 'person', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Machine words' },
			{ unit_id: 'import', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Machine words' },
			{ unit_id: 'nameless', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Machine words' }
		]
	});
	assert.equal(result.batch_id, null);
	assert.equal(result.counts.rejected, 3);
	for (const id of ['person', 'import', 'nameless']) {
		assert.equal(unitRow(db, id).translation_text !== 'Machine words', true);
	}
});

test('overwrite_human replaces a human line only with a matching base translation', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'person', { translation_text: 'Person work', translator_name: 'yuki', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	const wrongBase = saveBatch({
		agent: 'atlas',
		overwrite_human: true,
		translations: [{ unit_id: 'person', base_revision: 0, base_original_text: 'こんにちは', base_translation_text: 'Old words', translation_text: 'Machine words' }]
	});
	assert.equal(wrongBase.batch_id, null);
	assert.equal(wrongBase.rejected[0].code, 'stale');
	const right = saveBatch({
		agent: 'atlas',
		overwrite_human: true,
		translations: [{ unit_id: 'person', base_revision: 0, base_original_text: 'こんにちは', base_translation_text: 'Person work', translation_text: 'Machine words' }]
	});
	assert.equal(right.counts.saved, 1);
	assert.equal(unitRow(db, 'person').translation_text, 'Machine words');
	assert.equal(unitRow(db, 'person').translator_name, '[agent] atlas');
});

test('machine lines are replaceable without the flag', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'draft', { translation_text: 'Draft words', translator_name: 'ai-draft', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	seedUnit(db, 'other-agent', { translation_text: 'Other agent words', translator_name: '[agent] zeus', status: 'translated', updated_at: '2026-01-01 00:00:00' });
	const result = saveBatch({
		agent: 'atlas',
		translations: [
			{ unit_id: 'draft', base_revision: 0, base_original_text: 'こんにちは', base_translation_text: 'Draft words', translation_text: 'Fresh draft' },
			{ unit_id: 'other-agent', base_revision: 0, base_original_text: 'こんにちは', base_translation_text: 'Other agent words', translation_text: 'Fresh words' }
		]
	});
	assert.equal(result.counts.saved, 2);
	assert.equal(unitRow(db, 'draft').translation_text, 'Fresh draft');
	assert.equal(unitRow(db, 'other-agent').translator_name, '[agent] atlas');
});

test('100 lines are accepted and 101 lines are refused', async () => {
	const { getDb, saveBatch, MAX_BATCH_LINES } = await loadInMemory();
	assert.equal(MAX_BATCH_LINES, 100);
	const db = getDb();
	const lines = [];
	for (let i = 0; i < 101; i += 1) {
		const unitId = `bulk-${i}`;
		seedUnit(db, unitId);
		lines.push({ unit_id: unitId, base_revision: 0, base_original_text: 'こんにちは', translation_text: `Line ${i}` });
	}
	const full = lines.slice(0, 100);
	const accepted = saveBatch({ agent: 'atlas', translations: full });
	assert.equal(accepted.counts.saved, 100);
	assert.throws(() => saveBatch({ agent: 'atlas', translations: lines }), { status: 400 });
});

test('a malformed line refuses the call and saves nothing', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'good');
	assert.throws(() => saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'good', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Saved?' },
		{ unit_id: 'good', base_revision: 'not-an-integer', base_original_text: 'こんにちは', translation_text: 'Broken' }
	] }), { status: 400 });
	assert.equal(unitRow(db, 'good').translation_text, '');
	assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_batches').get().count, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_batch_lines').get().count, 0);
});

test('undo restores text, status, translator name and updated_at exactly', async () => {
	const { getDb, saveBatch, undoBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh', { status: 'review', translator_name: '', updated_at: '2025-12-31 12:00:00' });
	const saved = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	const undo = undoBatch(saved.batch_id);
	assert.equal(undo.counts.restored, 1);
	assert.equal(undo.skipped.length, 0);
	const after = unitRow(db, 'fresh');
	assert.equal(after.translation_text, '');
	assert.equal(after.status, 'review');
	assert.equal(after.translator_name, '');
	assert.equal(after.updated_at, '2025-12-31 12:00:00');
	assert.deepEqual(undo.restored, [{ unit_id: 'fresh', translation_text: '' }]);
});

test('undo skips a line a person changed, even with identical text', async () => {
	const { getDb, saveBatch, undoBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	const saved = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	// Same text, different name and timestamp: still a change by a person.
	db.prepare(`UPDATE translation_units SET translator_name = 'yuki', updated_at = '2026-06-01 00:00:00' WHERE unit_id = 'fresh'`).run();
	const undo = undoBatch(saved.batch_id);
	assert.equal(undo.counts.restored, 0);
	assert.equal(undo.skipped[0].code, 'changed_since');
	assert.equal(unitRow(db, 'fresh').translation_text, 'Hello there');
	assert.equal(unitRow(db, 'fresh').translator_name, 'yuki');
});

test('undo of an older batch skips lines owned by a newer batch and works after its undo', async () => {
	const { getDb, saveBatch, undoBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	seedUnit(db, 'second');
	const first = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Old words' },
		{ unit_id: 'second', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Old words too' }
	] });
	const second = saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'second', base_revision: 1, base_original_text: 'こんにちは', base_translation_text: 'Old words too', translation_text: 'New words too' }
	] });
	const blocked = undoBatch(first.batch_id);
	assert.equal(blocked.counts.restored, 1);
	const blockedSkips = blocked.skipped.map((s) => s.unit_id);
	assert.deepEqual(blockedSkips, ['second']);
	assert.equal(blocked.skipped[0].code, 'changed_since');
	assert.equal(unitRow(db, 'second').translation_text, 'New words too');
	// After the newer batch is undone, the older one can restore its line.
	undoBatch(second.batch_id);
	const later = undoBatch(first.batch_id);
	assert.equal(later.counts.restored, 1);
	// Batch 1 restores the state it recorded when it saved: the original seed
	// values, not the intermediate text batch 2 had snapshotted.
	assert.equal(unitRow(db, 'second').translation_text, '');
	assert.equal(unitRow(db, 'second').translator_name, '');
	assert.equal(unitRow(db, 'second').status, 'new');
});

test('a second undo restores nothing', async () => {
	const { getDb, saveBatch, undoBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	const saved = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	const first = undoBatch(saved.batch_id);
	assert.equal(first.counts.restored, 1);
	const second = undoBatch(saved.batch_id);
	assert.equal(second.counts.restored, 0);
	assert.equal(second.counts.skipped, 1);
	assert.equal(second.skipped[0].code, 'already_undone');
});

test('undo still works when the nightly import reset revision to 0', async () => {
	const { getDb, saveBatch, undoBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	const saved = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Hello there' }] });
	// The rebuild keeps text, translator name and updated_at but resets revision.
	db.prepare('UPDATE translation_units SET revision = 0 WHERE unit_id = ?').run('fresh');
	const undo = undoBatch(saved.batch_id);
	assert.equal(undo.counts.restored, 1);
	assert.equal(unitRow(db, 'fresh').translation_text, '');
});

test('a real failure inside the transaction rolls everything back', async () => {
	const { getDb, saveBatch } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'good');
	db.exec(`CREATE TRIGGER fail_saves BEFORE INSERT ON agent_batch_lines
		BEGIN SELECT raise(ABORT, 'forced failure'); END`);
	assert.throws(() => saveBatch({ agent: 'atlas', translations: [
		{ unit_id: 'good', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Saved words' }
	] }));
	db.exec('DROP TRIGGER fail_saves');
	assert.equal(unitRow(db, 'good').translation_text, '');
	assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_batches').get().count, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_batch_lines').get().count, 0);
});

test('listBatches returns newest first with line counts and a boolean flag', async () => {
	const { getDb, saveBatch, undoBatch, listBatches } = await loadInMemory();
	const db = getDb();
	seedUnit(db, 'fresh');
	seedUnit(db, 'second');
	const first = saveBatch({ agent: 'atlas', translations: [{ unit_id: 'fresh', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'First words' }] });
	const second = saveBatch({ agent: 'hermes', overwrite_human: true, translations: [{ unit_id: 'second', base_revision: 0, base_original_text: 'こんにちは', translation_text: 'Second words' }] });
	assert.notEqual(first.batch_id, second.batch_id);
	undoBatch(first.batch_id);
	const batches = listBatches();
	assert.equal(batches.length, 2);
	// Same second-resolution timestamps: newest by id first.
	assert.equal(batches[0].batch_id, second.batch_id);
	assert.equal(batches[0].agent, '[agent] hermes');
	assert.equal(batches[0].overwrite_human, true);
	assert.equal(batches[0].lines, 1);
	assert.equal(batches[0].lines_undone, 0);
	assert.equal(batches[0].undone_at, null);
	assert.equal(batches[1].batch_id, first.batch_id);
	assert.equal(batches[1].overwrite_human, false);
	assert.equal(batches[1].lines, 1);
	assert.equal(batches[1].lines_undone, 1);
	assert.equal(typeof batches[1].undone_at, 'string');
});

test('undoBatch rejects bad input and unknown batches', async () => {
	const { undoBatch } = await loadInMemory();
	assert.throws(() => undoBatch(''), { status: 400 });
	assert.throws(() => undoBatch(null), { status: 400 });
	assert.throws(() => undoBatch('no-such-batch'), { status: 404 });
});

test('migration adds the batch tables to an old database without touching existing rows', async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'batches-migration-'));
	const dbPath = path.join(dir, 'old.sqlite3');
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// An old-schema database: translation_units without the migration's columns, a
	// user, and a suggestion.
	const seed = new DatabaseSync(dbPath);
	seed.exec(`CREATE TABLE translation_units (
		unit_id TEXT PRIMARY KEY,
		original_text TEXT NOT NULL DEFAULT '',
		translation_text TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT 'new',
		scope_type TEXT NOT NULL DEFAULT 'category',
		scope_id TEXT NOT NULL DEFAULT '',
		source_type TEXT NOT NULL DEFAULT 'localization',
		source_file TEXT NOT NULL DEFAULT 'story.txt',
		field_path TEXT NOT NULL DEFAULT 'text',
		category TEXT NOT NULL DEFAULT 'story',
		speaker TEXT NOT NULL DEFAULT '',
		line_no INTEGER,
		record_id TEXT NOT NULL DEFAULT '',
		updated_at TEXT NOT NULL DEFAULT ''
	);
	CREATE TABLE users (
		nickname TEXT PRIMARY KEY,
		pin TEXT NOT NULL,
		created_at TEXT NOT NULL,
		last_seen_at TEXT NOT NULL
	);
	CREATE TABLE ai_suggestions (
		unit_id TEXT PRIMARY KEY,
		translation_text TEXT NOT NULL,
		reason TEXT NOT NULL,
		reference_unit_ids TEXT NOT NULL DEFAULT '[]',
		base_revision INTEGER NOT NULL,
		base_original_text TEXT NOT NULL,
		base_translation_text TEXT NOT NULL,
		created_at TEXT NOT NULL,
		accepted_at TEXT,
		accepted_by TEXT
	);
	INSERT INTO translation_units (unit_id, original_text, translation_text, status, updated_at)
		VALUES ('old-unit', 'こんにちは', '旧訳', 'review', '2025-01-01 00:00:00');
	INSERT INTO users VALUES ('yuki', '123456', '2025-01-01 00:00:00', '2025-01-01 00:00:00');
	INSERT INTO ai_suggestions (unit_id, translation_text, reason, base_revision, base_original_text, base_translation_text, created_at)
		VALUES ('old-unit', 'Suggested words', 'Because', 0, 'こんにちは', '旧訳', '2025-01-02 00:00:00');`);
	seed.close();

	const withDbPath = (source) => dataUrl(source
		.replace('const dbPath = process.env.DB_PATH', `const dbPath = ${JSON.stringify(dbPath)}; // `));
	const dbUrl = withDbPath(read('../src/lib/server/db.js'));
	const { getDb } = await import(dbUrl);
	const db = getDb();

	const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_batches', 'agent_batch_lines') ORDER BY name`).all();
	assert.deepEqual(tables.map((row) => row.name), ['agent_batch_lines', 'agent_batches']);
	const unit = db.prepare(`SELECT * FROM translation_units WHERE unit_id = 'old-unit'`).get();
	assert.equal(unit.translation_text, '旧訳');
	assert.equal(unit.status, 'review');
	assert.equal(unit.updated_at, '2025-01-01 00:00:00');
	assert.equal(unit.revision, 0);
	assert.equal(unit.translator_name, '');
	assert.equal(db.prepare(`SELECT nickname FROM users`).get().nickname, 'yuki');
	assert.equal(db.prepare(`SELECT translation_text FROM ai_suggestions WHERE unit_id = 'old-unit'`).get().translation_text, 'Suggested words');

	// Opening the same file again is harmless.
	const secondUrl = withDbPath(read('../src/lib/server/db.js')) + '#restart';
	const secondModule = await import(secondUrl);
	const second = secondModule.getDb();
	assert.deepEqual(second.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_batches', 'agent_batch_lines') ORDER BY name`).all(), tables);
	assert.equal(second.prepare(`SELECT COUNT(*) AS count FROM agent_batches`).get().count, 0);
	assert.equal(second.prepare(`SELECT translation_text FROM translation_units WHERE unit_id = 'old-unit'`).get().translation_text, '旧訳');
	second.close?.();
	db.close?.();
});
