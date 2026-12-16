import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { readFileSync } from 'node:fs';

// Throwaway in-memory database only: never open or modify the operating translation database.
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const dbUrl = dataUrl(read('../src/lib/server/db.js')
	.replace("import { dev } from '$app/environment';", 'const dev = false;')
	.replace('new DatabaseSync(dbPath)', "new DatabaseSync(':memory:')")
	// Minimal translation_units for applyLine's too_long checks (gate is never reached).
	.replace('migrate(db);', `db.exec("CREATE TABLE translation_units(unit_id TEXT PRIMARY KEY, original_text TEXT NOT NULL, translation_text TEXT DEFAULT '', translator_name TEXT DEFAULT '', status TEXT DEFAULT 'new', updated_at TEXT DEFAULT '', revision INTEGER NOT NULL DEFAULT 0)"); migrate(db);`));
const { getDb } = await import(dbUrl);
const db = getDb();
const replaceDb = (source) => source.replace("'$lib/server/db.js'", JSON.stringify(dbUrl));
const agentNamesUrl = dataUrl(read('../src/lib/server/agent-names.js'));
const pinUrl = dataUrl(replaceDb(read('../src/lib/server/pin.js'))
	.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl)));
const adminUrl = dataUrl(replaceDb(read('../src/lib/server/admin.js'))
	.replace("'$lib/server/pin.js'", JSON.stringify(pinUrl)));
const userUrl = dataUrl(replaceDb(read('../src/routes/api/user/+server.js'))
	.replace("'$lib/server/admin.js'", JSON.stringify(adminUrl))
	.replace("'$lib/server/pin.js'", JSON.stringify(pinUrl))
	.replace("'$lib/server/agent-names.js'", JSON.stringify(agentNamesUrl)));

const POST = (await import(userUrl)).POST;
const { verifyUser } = await import(pinUrl);

after(() => {
	db.close();
});

const post = (body) => POST({ request: new Request('http://localhost/api/user', { method: 'POST', body: JSON.stringify(body) }) });
const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

test('/api/user rejects reserved nicknames case-insensitively with 400 and inserts no user row', async () => {
	for (const nickname of ['[agent] Atlas', '  [AGENT] atlas  ', '[bot] nightly', '[BOT] bot', 'ai-draft', ' AI-draft ']) {
		const response = await post({ nickname, pin: '123456' });
		assert.equal(response.status, 400, nickname);
		const body = await response.json();
		assert.match(body.error, /reserved/i, nickname);
	}
	assert.equal(userCount(), 0);
});

test('/api/user accepts a normal nickname and creates the user row', async () => {
	const response = await post({ nickname: 'yuki', pin: '654321' });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.user.nickname, 'yuki');
	const row = db.prepare('SELECT nickname FROM users WHERE nickname = ?').get('yuki');
	assert.equal(row.nickname, 'yuki');
	// A repeat login for the same nickname updates the row instead of duplicating it.
	const again = await post({ nickname: 'yuki', pin: '654321' });
	assert.equal(again.status, 200);
	assert.equal(userCount(), 1);
});

test('verifyUser returns null for a reserved nickname even with a matching legacy PIN row', () => {
	// Legacy plaintext-PIN row, exactly the kind of leftover a reserved nickname could have.
	db.prepare('INSERT INTO users (nickname, pin, created_at, last_seen_at) VALUES (?, ?, ?, ?)')
		.run('[agent] Atlas', '123456', '2025-01-01 00:00:00', '2025-01-01 00:00:00');
	assert.equal(verifyUser('[agent] Atlas', '123456'), null);
	assert.equal(verifyUser('  [AGENT] atlas ', '123456'), null);
	assert.equal(verifyUser('[BOT] nightly', '123456'), null);
	assert.equal(verifyUser('ai-draft', '123456'), null);
	// The legacy row's PIN was not upgraded: verification failed before any write.
	const row = db.prepare('SELECT pin FROM users WHERE nickname = ?').get('[agent] Atlas');
	assert.equal(row.pin, '123456');
	// A normal nickname still verifies against its own row.
	db.prepare('INSERT INTO users (nickname, pin, created_at, last_seen_at) VALUES (?, ?, ?, ?)')
		.run('yuki2', '999888', '2025-01-01 00:00:00', '2025-01-01 00:00:00');
	assert.deepEqual(verifyUser('yuki2', '999888'), { nickname: 'yuki2' });
});