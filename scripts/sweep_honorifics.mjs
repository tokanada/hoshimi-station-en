#!/usr/bin/env node
// Sweep already-translated units where the Japanese source uses {user} with an
// honorific but the English dropped it. Asks the model to add the hyphenated
// suffix ({user}-san / -kun / -chan / -sama) with the smallest possible edit,
// then stores the result as an ai_suggestions row (nothing touches
// translation_text unless --accept-as is given).
//
//   node scripts/sweep_honorifics.mjs [--dry-run] [--limit N] [--batch N]
//        [--concurrency N] [--model NAME] [--accept-as NAME] [--db PATH]
//
// Default is dry run: it prints the proposed diffs and writes nothing.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'app/src/lib/server');

// Load KEY=value lines from sync.env (gitignored) without overriding the real environment.
try {
	for (const line of readFileSync(path.join(root, 'sync.env'), 'utf8').split('\n')) {
		const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		if (!m || process.env[m[1]] !== undefined) continue;
		process.env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
	}
} catch {}

const args = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = args.includes('--dry-run') || !args.includes('--apply');
const limit = Number(opt('limit', 0)) || Infinity;
const batchSize = Math.min(Number(opt('batch', 25)) || 25, 60);
const concurrency = Math.max(1, Number(opt('concurrency', 3)) || 3);
const acceptAs = String(opt('accept-as', '')).trim();
process.env.DB_PATH = path.resolve(opt('db', process.env.DB_PATH || path.join(root, 'data/hoshimi.sqlite3')));
process.env.PROJECT_ROOT ||= root;

// '$lib' only resolves under Vite, so load server modules as data: URLs with the alias rewritten.
const cache = new Map();
function load(name) {
	if (!cache.has(name)) {
		let source = readFileSync(path.join(serverDir, name), 'utf8')
			.replace("import { dev } from '$app/environment';", 'const dev = false;');
		source = source.replace(/'\$lib\/server\/([\w.-]+)'/g, (_, dep) => JSON.stringify(load(dep)));
		cache.set(name, 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
	}
	return cache.get(name);
}
const client = await import(pathToFileURL(path.join(serverDir, 'ai-client.js')).href);
const { getDb, all } = await import(load('db.js'));
const { validateCandidate } = await import(load('gate.js'));
const { recordReview } = await import(load('codex-reviews.js'));
const { acceptSuggestion } = await import(load('ai-suggestions.js'));

const model = String(opt('model', process.env.SWEEP_MODEL || '')).trim() || client.aiModel();
const db = getDb();

const HONORIFIC = { 'さん': '-san', 'くん': '-kun', '君': '-kun', 'ちゃん': '-chan', '様': '-sama' };
const jpHonorific = /\{user\}(さん|くん|君|ちゃん|様)/g;
const hasSuffix = /\{user\}-(?:san|kun|chan|sama)\b/;
const cjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff01-\uff60]/;

const rows = all(`SELECT u.unit_id, u.category, u.field_path, u.speaker, u.source_file,
		u.original_text, u.translation_text
	FROM translation_units u
	LEFT JOIN ai_suggestions s ON s.unit_id = u.unit_id AND s.accepted_at IS NULL
	WHERE s.unit_id IS NULL AND TRIM(u.translation_text) <> ''
	  AND u.original_text LIKE '%{user}%'
	ORDER BY u.unit_id`);

const targets = rows.filter((r) => {
	if (!/\{user\}(さん|くん|君|ちゃん|様)/.test(r.original_text)) return false;
	if (!r.translation_text.includes('{user}')) return false;
	if (hasSuffix.test(r.translation_text)) return false;
	if (cjk.test(r.translation_text)) return false;
	return true;
}).slice(0, Number.isFinite(limit) ? limit : undefined);

console.log(`${targets.length} units need an honorific suffix (model ${model})` + (dryRun ? ' [dry run]' : ''));
if (!targets.length) process.exit(0);
if (!dryRun && !client.aiApiKey()) {
	console.error('No AI key: set GEMINI_API_KEY, HYPER_API_KEY or OPENAI_API_KEY.');
	process.exit(2);
}

const PROMPT_HEAD = `You are revising existing English localisation lines for a Japanese idol-game.

Each line addresses the player as {user}. The Japanese source puts an honorific right after the player's name, and the English line must keep it as a hyphenated romaji suffix, with no space:
  {user}さん -> {user}-san
  {user}くん and {user}君 -> {user}-kun
  {user}ちゃん -> {user}-chan
  {user}様 -> {user}-sama

Rules:
- The English line already reads well; change as little as possible. Usually the only change is inserting the suffix after {user}.
- If the suffix cannot simply be glued on (for example "{user}'s side"), adjust the fewest words needed to keep the sentence natural. Corpus style allows "{user}-san's side" as well, so prefer the smaller edit.
- Keep every other word, contraction, ellipsis, comma, capital letter, line break and placeholder exactly as it is. Do not rephrase, do not fix unrelated style, do not add or remove {user}.
- If a line already contains the player's honorific in some other way, keep it.
- One entry per input unit, same unit_id, complete text.

Return ONLY a JSON array, no prose and no code fence:
[{"unit_id":"...","translation_text":"..."}]

Units:`;

function diffWords(before, after) {
	const a = before.split(/(\s+)/);
	const b = after.split(/(\s+)/);
	const n = a.length, m = b.length;
	// LCS table, small strings only
	const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
	return Math.max(n, m) - dp[0][0];
}

function checkSuggestion(unit, text) {
	if (!text || !text.trim()) return 'empty';
	if (text === unit.translation_text) return 'unchanged';
	if (cjk.test(text)) return 'cjk';
	if (!hasSuffix.test(text)) return 'no suffix';
	const before = (unit.translation_text.match(/\{user\}/g) || []).length;
	const after = (text.match(/\{user\}/g) || []).length;
	if (before !== after) return `placeholder count ${before}->${after}`;
	if (client.missingPlaceholders(unit.original_text, text).length) return 'missing placeholder';
	if (text.length < unit.translation_text.length) return 'shorter than source line';
	if (text.length > unit.translation_text.length + 60) return 'too much added';
	if (diffWords(unit.translation_text, text) > 6) return 'too many edits';
	const gate = validateCandidate(unit, text);
	if (gate && !gate.ok) return `gate: ${gate.errors.join('; ')}`;
	return null;
}

const stats = { units: 0, proposed: 0, rejected: 0, inserted: 0, accepted: 0, failedBatches: 0, tokensIn: 0, tokensOut: 0 };
const rejections = new Map();
const proposals = [];

async function runBatch(batch, index) {
	const payload = batch.map((r, i) => ({
		n: index * batchSize + i + 1,
		unit_id: r.unit_id,
		original_text: r.original_text,
		translation_text: r.translation_text
	}));
	const prompt = `${PROMPT_HEAD}\n${JSON.stringify(payload, null, 0)}`;
	const result = await client.requestAi(model, prompt);
	if (!result.data) {
		stats.failedBatches++;
		console.error(`  batch ${index + 1}: request failed: ${JSON.stringify(result.failures ?? result).slice(0, 300)}`);
		return;
	}
	stats.tokensIn += result.data?.usage?.prompt_tokens ?? 0;
	stats.tokensOut += result.data?.usage?.completion_tokens ?? 0;
	let parsed;
	try { parsed = client.parseJsonText(client.extractOutputText(result.data)); } catch { parsed = null; }
	if (!Array.isArray(parsed)) {
		stats.failedBatches++;
		console.error(`  batch ${index + 1}: unparseable output`);
		return;
	}
	const byId = new Map(batch.map((r) => [r.unit_id, r]));
	for (const item of parsed) {
		const unit = byId.get(String(item?.unit_id ?? ''));
		if (!unit) continue;
		const raw = client.readTranslationText(item);
		if (raw === null || raw === undefined) { stats.rejected++; continue; }
		const text = client.normalizeLineBreaks(unit.original_text, String(raw)).trim();
		const why = checkSuggestion(unit, text);
		if (why) {
			stats.rejected++;
			rejections.set(why, (rejections.get(why) || 0) + 1);
			continue;
		}
		proposals.push({ unit, text });
	}
}

const started = Date.now();
for (let i = 0; i < targets.length; i += batchSize * concurrency) {
	const slice = targets.slice(i, i + batchSize * concurrency);
	const jobs = [];
	for (let j = 0; j < slice.length; j += batchSize) {
		jobs.push(runBatch(slice.slice(j, j + batchSize), Math.floor(i / batchSize) + Math.floor(j / batchSize)));
	}
	await Promise.all(jobs);
	console.log(`  ${Math.min(i + slice.length, targets.length)}/${targets.length} units processed, ${proposals.length} proposals`);
}

stats.units = targets.length;
stats.proposed = proposals.length;

for (const { unit, text } of dryRun ? proposals.slice(0, 30) : proposals) {
	console.log(`\n${unit.unit_id}\n  - ${unit.translation_text}\n  + ${text}`);
}

if (dryRun) {
	console.log(`\n${JSON.stringify(stats)}`);
	console.log('rejections:', Object.fromEntries(rejections));
	console.log(`elapsed ${((Date.now() - started) / 1000).toFixed(0)}s`);
	process.exit(0);
}

for (const { unit, text } of proposals) {
	const cur = db.prepare('SELECT revision, original_text, translation_text FROM translation_units WHERE unit_id = ?').get(unit.unit_id);
	if (!cur || cur.translation_text !== unit.translation_text) { stats.rejected++; continue; }
	const createdAt = `${new Date().toISOString()}/${randomUUID()}`;
	db.exec('BEGIN IMMEDIATE');
	try {
		db.prepare(`INSERT INTO ai_suggestions (unit_id, translation_text, reason, reference_unit_ids,
			base_revision, base_original_text, base_translation_text, created_at)
			VALUES (?, ?, 'honorific sweep', '[]', ?, ?, ?, ?)
			ON CONFLICT(unit_id) DO UPDATE SET translation_text = excluded.translation_text,
			reason = excluded.reason, reference_unit_ids = '[]', base_revision = excluded.base_revision,
			base_original_text = excluded.base_original_text, base_translation_text = excluded.base_translation_text,
			created_at = excluded.created_at, accepted_at = NULL, accepted_by = NULL`)
			.run(unit.unit_id, text, cur.revision, cur.original_text, cur.translation_text, createdAt);
		recordReview({ unit_id: unit.unit_id, base_revision: cur.revision, base_original_text: cur.original_text,
			base_translation_text: cur.translation_text }, 'suggested', 'honorific sweep');
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		console.error(`  ${unit.unit_id}: ${error.message}`);
		continue;
	}
	stats.inserted++;
	if (acceptAs) {
		try { acceptSuggestion(unit.unit_id, acceptAs, createdAt); stats.accepted++; }
		catch (error) { console.error(`  ${unit.unit_id}: accept: ${error.message}`); }
	}
}

console.log(`\n${JSON.stringify(stats)}`);
console.log('rejections:', Object.fromEntries(rejections));
console.log(`elapsed ${((Date.now() - started) / 1000).toFixed(0)}s`);
process.exit(stats.failedBatches && !stats.proposed ? 1 : 0);
