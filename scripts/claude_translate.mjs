#!/usr/bin/env node
// High-quality pass for the remaining untranslated units:
//   - reuse trusted existing translations for identical Japanese (gate-checked, bracket/dash normalized)
//   - draft with a configurable model, review with a second model
//   - dedupe by original_text, then propagate the result to every duplicate unit
//   - repair gate failures, auto-accept only gate-passing text
//
//   docker run --rm -u 1001:1001 -v "$PWD":/w -w /w node:22-slim \
//     node scripts/claude_translate.mjs [--dry-run] [--limit N] [--batch N] [--max-usd N]
//                                       [--no-review] [--skip-reuse] [--db PATH]
//                                       [--provider openrouter|anthropic]
//   ... --verify-since 'YYYY-MM-DD HH:MM:SS'   # audit units updated since then, no writes
//   ... --unify-drafts [--dry-run]             # align ai-draft rows to trusted translations
//
// The provider is taken from LLM_PROVIDER or inferred from the available key. OpenRouter
// reads OPENROUTER_API_KEY; the direct Anthropic path reads CLAUDE_API_KEY. Model IDs come
// from CLAUDE_DRAFT_MODEL / CLAUDE_REVIEW_MODEL. Runs as the data owner (uid 1001) because
// it reads sync.env and writes the SQLite DB. Host node 20 has no node:sqlite; use node:22.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'app/src/lib/server');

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
const dryRun = args.includes('--dry-run');
const noReview = args.includes('--no-review');
const skipReuse = args.includes('--skip-reuse');
const limit = Number(opt('limit', 0)) || Infinity;
const batchSize = Math.min(Math.max(Number(opt('batch', 30)) || 30, 1), 60);
const maxUsd = Number(opt('max-usd', 5)) || 5;

process.env.DB_PATH = path.resolve(opt('db', process.env.DB_PATH || path.join(root, 'data/hoshimi.sqlite3')));
process.env.PROJECT_ROOT ||= root;

const provider = String(opt('provider', process.env.LLM_PROVIDER || (process.env.OPENROUTER_API_KEY ? 'openrouter' : 'anthropic')))
	.trim()
	.toLowerCase();
const isOpenRouter = provider === 'openrouter' || provider === 'openrouter.ai';
const DRAFT_MODEL = String(process.env.CLAUDE_DRAFT_MODEL || (isOpenRouter ? 'z-ai/glm-5.3-flash' : 'claude-opus-5-5')).trim();
const REVIEW_MODEL = String(process.env.CLAUDE_REVIEW_MODEL || (isOpenRouter ? 'qwen/qwen3.8-flash' : 'claude-sonnet-5-5')).trim();
const API_URL = isOpenRouter
	? 'https://openrouter.ai/api/v1/chat/completions'
	: 'https://api.anthropic.com/v1/chat/completions';
const PRICES = {
	'claude-opus-5-5': { in: 4, out: 20 },
	'claude-sonnet-5-5': { in: 2, out: 10 },
	'z-ai/glm-5.3-flash': { in: 0.018, out: 0.1402 },
	'qwen/qwen3.8-flash': { in: 0.15, out: 0.47 }
};
const apiKey = String((isOpenRouter ? process.env.OPENROUTER_API_KEY : process.env.CLAUDE_API_KEY) || '').trim();
const shortModel = (model) => String(model).includes('/') ? String(model).split('/').pop() : String(model);
const acceptAs = String(
	process.env.TRANSLATOR_NAME || [...new Set([shortModel(DRAFT_MODEL), shortModel(REVIEW_MODEL)])].join('+')
).trim();
const NAME_NOTES = [
	'Additional name and term notes for this batch:',
	'- 葉ちゃん = Yo-chan.',
	'- 優ちゃん = Yu-chan.',
	'- 莉央さん = Rio-san.',
	'- Keep honorifics exactly as the guidelines require. Do not drop -chan or -san from names.',
	'- Keep ★5 as ★5; do not expand it to "5-Star".',
	'- Keep PVP_S as PVP_S.',
	'- In mission/task text, follow the shipped すごろく term. Most mission lines use "Sugoroku"; do not switch those to "Board Game".'
].join('\n');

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
const { getDb } = await import(load('db.js'));
const { validateCandidate } = await import(load('gate.js'));
const { recordReview } = await import(load('codex-reviews.js'));
const { acceptSuggestion } = await import(load('ai-suggestions.js'));

const db = getDb();
const startedAt = Date.now();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const log = (...parts) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- usage / budget ---------------------------------------------------------
const usage = new Map();
function addUsage(model, data) {
	const u = data?.usage || {};
	const entry = usage.get(model) || { calls: 0, prompt: 0, completion: 0 };
	entry.calls++;
	entry.prompt += Number(u.prompt_tokens || 0);
	entry.completion += Number(u.completion_tokens || 0);
	usage.set(model, entry);
}
function costOf(model, entry) {
	const p = PRICES[model] || (model === 'claude-haiku-5-5' ? { in: 0.1, out: 0.5 } : { in: 0, out: 0 });
	return (entry.prompt * p.in + entry.completion * p.out) / 1_000_000;
}
function spentUsd() {
	let total = 0;
	for (const [model, entry] of usage) total += costOf(model, entry);
	return total;
}

// --- normalization + validation --------------------------------------------
// The gate counts ASCII [..] tokens and demands a leading ―― for narration.
// Seed translations often render JP 【…】 as ASCII [..]; convert back to full-width
// brackets when the source uses full-width brackets. Normalize long-dash variants too.
function normalizeCandidate(jp, translated) {
	let out = client.normalizeLineBreaks(jp, translated);
	out = client.sanitizeEndingPunctuation(jp, out).trim();
	if (!out) return out;
	// The flash models occasionally emit a two-period ellipsis; English uses three.
	out = out.replace(/(?<!\.)\.\.(?!\.)/g, '...');

	if (jp.startsWith('――') && !out.startsWith('――')) {
		const match = out.match(/^[\s\u2010-\u2015\u30FC\u3163\u3164\uFF70\u30A0-\u30FF\-–—ㅡ]+/);
		const rest = match ? out.slice(match[0].length) : out;
		out = '――' + rest.replace(/^\s+/, '');
	}

	const jpAscii = (jp.match(/\[[^\]]*\]/g) || []).length;
	const enAscii = (out.match(/\[[^\]]*\]/g) || []).length;
	if (enAscii > jpAscii && /[【［〔]/.test(jp)) {
		out = out.replace(/\[([^\]]*)\]/g, '【$1】');
	}
	return out;
}

function candidateIsClean(jp, text) {
	if (!text) return false;
	// Reject import mojibake (‚ „ Â Ã), replacement chars, and control characters.
	if (/[\u201A\u201E\u00C2\u00C3\uFFFD\u0080-\u009F]/.test(text)) return false;
	// Reject untranslated Japanese left in a trusted row.
	if (/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/.test(text)) return false;
	// Reject a trusted row that is only the source text (or a case variant of it).
	if (normalizeCandidate(jp, text) === String(jp).trim()) return false;
	return true;
}

function validateUnit(unit, text) {
	if (!text) return { ok: false, errors: ['empty translation'] };
	if (client.missingPlaceholders(unit.original_text, text).length) {
		return { ok: false, errors: [`missing placeholder(s): ${client.missingPlaceholders(unit.original_text, text).join(', ')}`] };
	}
	const gate = validateCandidate(unit, text);
	return { ok: !gate || gate.ok, errors: gate?.errors ?? [] };
}

// --- optional audit mode ----------------------------------------------------
const verifySince = String(opt('verify-since', '')).trim();
if (verifySince) {
	const rows = db.prepare(`SELECT * FROM translation_units WHERE updated_at >= ? AND TRIM(translation_text) <> ''`).all(verifySince);
	let failures = 0;
	for (const unit of rows) {
		const check = validateUnit(unit, unit.translation_text);
		if (check.ok) continue;
		failures++;
		if (failures <= 40) log(`FAIL ${unit.unit_id}: ${check.errors.join('; ')}`);
	}
	log(`audit: ${rows.length} units checked, ${failures} failures`);
	process.exit(failures ? 1 : 0);
}

// --- optional consistency pass ----------------------------------------------
// Where the same Japanese text has both ai-draft (flash-lite) rows and trusted rows,
// align the ai-draft rows to the dominant trusted translation. Gate-checked per unit.
const unifyDrafts = args.includes('--unify-drafts');
if (unifyDrafts) {
	const rows = db.prepare(`
		SELECT u.unit_id, u.original_text, u.translation_text, u.translator_name,
		       u.category, u.field_path, u.speaker, u.source_type
		FROM translation_units u
		JOIN (SELECT original_text FROM translation_units
		      WHERE translator_name = 'ai-draft' AND TRIM(translation_text) <> '' AND TRIM(original_text) <> ''
		      GROUP BY original_text) a ON a.original_text = u.original_text
		WHERE TRIM(u.translation_text) <> '' AND TRIM(u.original_text) <> ''
	`).all();

	const byText = new Map();
	for (const row of rows) {
		let group = byText.get(row.original_text);
		if (!group) byText.set(row.original_text, (group = []));
		group.push(row);
	}

	const updates = [];
	const stats = { groups: 0, updated: 0, already: 0, failed: 0, no_candidate: 0, by_source: {} };
	const updateStmt = db.prepare(`
		UPDATE translation_units
		SET translation_text = ?, status = 'translated', translator_name = ?, updated_at = datetime('now')
		WHERE unit_id = ? AND translator_name = 'ai-draft' AND translation_text = ?
	`);

	for (const units of byText.values()) {
		const aiUnits = units.filter((u) => u.translator_name === 'ai-draft');
		const trusted = units.filter((u) => u.translator_name && u.translator_name !== 'ai-draft');
		if (!aiUnits.length || !trusted.length) continue;
		// Don't unify punctuation/placeholder-only texts (e.g. "???" -> "????").
		if (!/[A-Za-z\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/.test(units[0].original_text)) continue;

		const candidateMap = new Map();
		for (const unit of trusted) {
			let candidate = candidateMap.get(unit.translation_text);
			if (!candidate) {
				candidateMap.set(unit.translation_text, (candidate = { text: unit.translation_text, count: 0, translators: new Map(), claude: false }));
			}
			candidate.count++;
			candidate.translators.set(unit.translator_name, (candidate.translators.get(unit.translator_name) || 0) + 1);
			if (unit.translator_name === 'claude-opus-5-5+sonnet-5-5') candidate.claude = true;
		}
		const jp = units[0].original_text;
		const candidates = [...candidateMap.values()]
			.filter((candidate) => candidateIsClean(jp, candidate.text))
			.sort((a, b) => (Number(b.claude) - Number(a.claude)) || (b.count - a.count));

		let best = null;
		for (const candidate of candidates.slice(0, 6)) {
			const passes = [];
			for (const unit of aiUnits) {
				const text = normalizeCandidate(unit.original_text, candidate.text);
				if (validateUnit(unit, text).ok) passes.push({ unit, text });
			}
			if (!best || passes.length > best.passes.length || (passes.length === best.passes.length && candidate.claude && !best.candidate.claude)) {
				best = { candidate, passes };
			}
			if (passes.length === aiUnits.length) break;
		}
		if (!best || !best.passes.length) { stats.no_candidate++; continue; }
		stats.groups++;

		const translator = best.candidate.claude
			? 'claude-opus-5-5+sonnet-5-5'
			: [...best.candidate.translators.entries()].sort((a, b) => b[1] - a[1])[0][0];

		for (const pass of best.passes) {
			if (pass.unit.translation_text === pass.text) { stats.already++; continue; }
			updates.push({ unit: pass.unit, text: pass.text, translator });
			stats.by_source[translator] = (stats.by_source[translator] || 0) + 1;
		}
		stats.failed += aiUnits.length - best.passes.length;
	}

	if (!dryRun && updates.length) {
		db.exec('BEGIN IMMEDIATE');
		try {
			for (const entry of updates) {
				stats.updated += updateStmt.run(entry.text, entry.translator, entry.unit.unit_id, entry.unit.translation_text).changes;
			}
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
	} else if (dryRun) {
		stats.updated = updates.length;
	}

	if (dryRun && args.includes('--show-updates')) {
		for (const entry of updates) {
			console.log(JSON.stringify({
				unit_id: entry.unit.unit_id,
				old: entry.unit.translation_text,
				new: entry.text,
				translator: entry.translator,
			}));
		}
	}

	console.log(JSON.stringify({ dry_run: dryRun, ...stats }, null, 2));
	process.exit(stats.failed ? 1 : 0);
}

// --- gather targets ---------------------------------------------------------
const targets = db.prepare(`
	SELECT unit_id, source_type, category, source_file, field_path, speaker,
	       original_text, translation_text
	FROM translation_units
	WHERE TRIM(translation_text) = '' AND TRIM(original_text) <> ''
	ORDER BY source_file, unit_id
`).all();

const groups = new Map();
for (const unit of targets) {
	let group = groups.get(unit.original_text);
	if (!group) {
		group = { jp: unit.original_text, units: [], reuse: [], needAi: [] };
		groups.set(unit.original_text, group);
	}
	group.units.push(unit);
}

log(`${targets.length} untranslated units in ${groups.size} distinct texts`);

db.exec('CREATE TEMP TABLE IF NOT EXISTS target_texts(text TEXT PRIMARY KEY)');
db.exec('DELETE FROM target_texts');
const insertText = db.prepare('INSERT OR IGNORE INTO target_texts(text) VALUES (?)');
for (const jp of groups.keys()) insertText.run(jp);

// Trusted rows = anything a human or the shipped seed wrote; ai-draft rows are not trusted.
const variants = db.prepare(`
	SELECT u.original_text, u.translation_text, u.translator_name, COUNT(*) AS uses
	FROM translation_units u
	JOIN target_texts t ON t.text = u.original_text
	WHERE TRIM(u.translation_text) <> ''
	  AND TRIM(u.translator_name) <> ''
	  AND u.translator_name NOT LIKE 'ai-draft%'
	GROUP BY u.original_text, u.translation_text
	ORDER BY u.original_text, uses DESC, LENGTH(u.translation_text)
`).all();

const variantsByText = new Map();
for (const row of variants) {
	let list = variantsByText.get(row.original_text);
	if (!list) variantsByText.set(row.original_text, (list = []));
	list.push(row);
}

// Gacha name fields render the title over two lines. These six titles were the only
// leftovers; the seed already ships the same titles without 選べる/with the banner suffix,
// so the phrasing below is copied verbatim from those trusted rows.
const SEED_TITLES = new Map([
	['【復刻】選べる\n芽衣誕生日', '【Rerun】Selectable\nMei Birthday'],
	['【復刻】選べる\n渚誕生日', '【Rerun】Selectable\nNagisa Birthday'],
	['【復刻】選べる\n莉央誕生日', '【Rerun】Selectable\nRio Birthday'],
	['【復刻】選べる\nすず誕生日', '【Rerun】Selectable\nSuzu Birthday'],
	['【復刻】選べる\n沙季誕生日', '【Rerun】Selectable\nSaki Birthday'],
	['【復刻】選べる\n雫誕生日', '【Rerun】Selectable\nShizuku Birthday']
]);

// --- choose reuse -----------------------------------------------------------
let reuseUnits = 0;
let partialReuseGroups = 0;
for (const group of groups.values()) {
	let list = variantsByText.get(group.jp) || [];
	// Gacha title fields sometimes drop the trailing ガチャ that the seed's banner/period
	// text carries ("Period: … Gacha"). Recover the title from that trusted translation.
	if (!list.length && SEED_TITLES.has(group.jp)) {
		list = [{ translation_text: SEED_TITLES.get(group.jp), translator_name: '[seed] idolypride-en-data', uses: 1 }];
	}
	if (!list.length) {
		const periodVariants = variantsByText.get(`期間：${group.jp}ガチャ`);
		if (periodVariants) {
			list = periodVariants
				.map((variant) => {
					const match = variant.translation_text.match(/^Period:\s*(.*?)\s+Gacha$/);
					return match ? { ...variant, translation_text: match[1] } : null;
				})
				.filter(Boolean);
		}
	}
	let best = null;
	for (const variant of list) {
		const passes = [];
		for (const unit of group.units) {
			const normalized = normalizeCandidate(group.jp, variant.translation_text);
			if (validateUnit(unit, normalized).ok) passes.push({ unit, text: normalized, translator: variant.translator_name });
		}
		if (!best || passes.length > best.passes.length || (passes.length === best.passes.length && variant.uses > best.uses)) {
			best = { variant, uses: variant.uses, passes };
		}
	}
	if (best && best.passes.length) {
		group.reuse = best.passes;
		const passedIds = new Set(best.passes.map((p) => p.unit.unit_id));
		group.needAi = group.units.filter((u) => !passedIds.has(u.unit_id));
		reuseUnits += best.passes.length;
		if (group.needAi.length) partialReuseGroups++;
	} else {
		group.needAi = group.units.slice();
	}
}

// One work item per distinct text (or per leftover unit when a text only partially reuses).
const aiItems = [];
for (const group of groups.values()) {
	if (!group.needAi.length) continue;
	if (group.needAi.length === group.units.length) {
		aiItems.push({ key: `text:${group.jp}`, rep: group.needAi[0], units: group.needAi, jp: group.jp });
	} else {
		for (const unit of group.needAi) {
			aiItems.push({ key: `unit:${unit.unit_id}`, rep: unit, units: [unit], jp: group.jp });
		}
	}
}

log(`reuse: ${reuseUnits} units (${partialReuseGroups} partial groups); AI: ${aiItems.length} items / ${aiItems.reduce((n, i) => n + i.units.length, 0)} units`);
if (dryRun) {
	log('dry run: no API calls, no writes');
	const chars = [...groups.values()].reduce((n, g) => n + g.jp.length, 0);
	log(`source chars: ${chars}; batches at size ${batchSize}: ${Math.ceil(aiItems.length / batchSize)}`);
	process.exit(0);
}
if (!apiKey) {
	console.error(`${isOpenRouter ? 'OPENROUTER_API_KEY' : 'CLAUDE_API_KEY'} is missing (expected in sync.env).`);
	process.exit(2);
}

// --- Claude calls -----------------------------------------------------------
async function callModel(model, prompt, label) {
	const maxTokens = 12000;
	for (let attempt = 1; attempt <= 4; attempt++) {
		if (spentUsd() > maxUsd) throw new Error(`budget exceeded: $${spentUsd().toFixed(3)} > $${maxUsd}`);
		const started = Date.now();
		let response;
		try {
			const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
			if (isOpenRouter) {
				headers['HTTP-Referer'] = 'https://github.com/tokanada/ipr-translation-data-en';
				headers['X-Title'] = 'Hoshimi Station EN translation';
			}
			const body = { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
			if (isOpenRouter) body.reasoning = { effort: process.env.REASONING_EFFORT || 'low' };
			response = await fetch(API_URL, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(10 * 60 * 1000)
			});
		} catch (error) {
			if (attempt === 4) throw error;
			log(`${label}: network error (${error.message}); retry ${attempt}/3`);
			await sleep(3000 * attempt);
			continue;
		}
		const raw = await response.text();
		if (!response.ok) {
			const retryable = [429, 500, 502, 503, 504, 529].includes(response.status);
			if (retryable && attempt < 4) {
				log(`${label}: HTTP ${response.status}; retry ${attempt}/3`);
				await sleep(5000 * attempt);
				continue;
			}
			throw new Error(`${label}: HTTP ${response.status} ${raw.slice(0, 500)}`);
		}
		let data;
		try { data = JSON.parse(raw); } catch { throw new Error(`${label}: non-JSON response ${raw.slice(0, 300)}`); }
		addUsage(model, data);
		if (data?.choices?.[0]?.finish_reason === 'length') {
			throw new Error(`${label}: output truncated (max_tokens); lower --batch`);
		}
		log(`${label}: ${model} ${((Date.now() - started) / 1000).toFixed(1)}s in=${data?.usage?.prompt_tokens ?? '?'} out=${data?.usage?.completion_tokens ?? '?'}`);
		return data;
	}
	throw new Error(`${label}: exhausted retries`);
}

function parseItems(data) {
	const parsed = client.parseJsonText(client.extractOutputText(data));
	if (!Array.isArray(parsed)) throw new Error('model did not return a JSON array');
	return parsed;
}

function buildReviewPrompt(guidelines, rows) {
	return [
		'You are a senior English localization editor for a Japanese idol-game translation tool.',
		'Each item contains the Japanese source, its context, and a first-draft English translation.',
		'Rewrite the draft into final, release-quality English. Fix mistranslations, omissions, added meaning, literal or awkward phrasing, wrong names/terms, and inconsistent register. Keep the same meaning, tone, and level of detail. Do not summarize, expand, or add content.',
		'Keep placeholders ({user} etc.), tags, bracket tokens, and the source line-break style exactly. Use full-width brackets 【…】 when the source uses them; do not introduce ASCII square brackets unless the source has them.',
		'If the draft is already good, return it unchanged.',
		'Return ONLY a JSON array. Each item must be {"unit_id":"...","translation_text":"..."} with no markdown.',
		'Return one element for every input item, with the unit_id copied exactly.',
		'',
		`AI translation guidelines:\n${guidelines}`,
		'',
		`Items JSON:\n${JSON.stringify(rows, null, 2)}`
	].join('\n');
}

function buildRepairPrompt(rows) {
	return [
		'You are fixing English translations that failed an automated quality gate.',
		'For each item, keep the existing translation as close as possible and fix ONLY the listed problem(s). The result must pass the gate and still read as natural, faithful English.',
		'Do not add or remove meaning. Keep placeholders, tags, bracket style, and line breaks exactly as the source requires.',
		'Return ONLY a JSON array. Each item must be {"unit_id":"...","translation_text":"..."} with no markdown.',
		'',
		`Items JSON:\n${JSON.stringify(rows, null, 2)}`
	].join('\n');
}

// --- write helpers ----------------------------------------------------------
const updateUnit = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, status = 'translated', translator_name = ?, updated_at = datetime('now')
	WHERE unit_id = ? AND TRIM(translation_text) = ''
`);
const deletePending = db.prepare('DELETE FROM ai_suggestions WHERE unit_id = ? AND accepted_at IS NULL');

function writeReuse(entries) {
	if (!entries.length) return 0;
	let changed = 0;
	db.exec('BEGIN IMMEDIATE');
	try {
		for (const entry of entries) {
			changed += updateUnit.run(entry.text, entry.translator, entry.unit.unit_id).changes;
			deletePending.run(entry.unit.unit_id);
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return changed;
}

function writeAi(unit, text) {
	const createdAt = `${new Date().toISOString()}/${randomUUID()}`;
	const reason = 'claude opus 5.5 draft + sonnet 5.5 review';
	db.exec('BEGIN IMMEDIATE');
	try {
		const cur = db.prepare('SELECT revision, original_text, translation_text FROM translation_units WHERE unit_id = ?').get(unit.unit_id);
		if (!cur || cur.translation_text.trim()) {
			db.exec('ROLLBACK');
			return false;
		}
		db.prepare(`
			INSERT INTO ai_suggestions (unit_id, translation_text, reason, reference_unit_ids,
				base_revision, base_original_text, base_translation_text, created_at)
			VALUES (?, ?, ?, '[]', ?, ?, ?, ?)
			ON CONFLICT(unit_id) DO UPDATE SET translation_text = excluded.translation_text, reason = excluded.reason,
				reference_unit_ids = excluded.reference_unit_ids, base_revision = excluded.base_revision,
				base_original_text = excluded.base_original_text, base_translation_text = excluded.base_translation_text,
				created_at = excluded.created_at, accepted_at = NULL, accepted_by = NULL
		`).run(unit.unit_id, text, reason, cur.revision, cur.original_text, cur.translation_text, createdAt);
		recordReview({ unit_id: unit.unit_id, base_revision: cur.revision, base_original_text: cur.original_text, base_translation_text: cur.translation_text }, 'suggested', reason);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	acceptSuggestion(unit.unit_id, acceptAs, createdAt);
	return true;
}

// --- apply reuse first ------------------------------------------------------
const stats = { reuse: 0, ai: 0, reviewed: 0, repaired: 0, failed: 0, skipped: 0, failedUnits: [] };
if (reuseUnits && !skipReuse) {
	const entries = [];
	for (const group of groups.values()) entries.push(...group.reuse);
	stats.reuse = writeReuse(entries);
	log(`wrote ${stats.reuse} reused units`);
} else if (skipReuse) {
	log('--skip-reuse: leaving reused units untouched');
}

// --- AI batches -------------------------------------------------------------
const guidelines = `${client.loadAiGuidelines()}\n\n${NAME_NOTES}`;
const pendingItems = aiItems.slice(0, Number.isFinite(limit) ? limit : undefined);

// Group by source file so reference translations are relevant.
const byFile = new Map();
for (const item of pendingItems) {
	const file = item.rep.source_file || '';
	let list = byFile.get(file);
	if (!list) byFile.set(file, (list = []));
	list.push(item);
}

const refStmt = db.prepare(`
	SELECT unit_id, category, field_path, speaker, original_text, translation_text
	FROM translation_units
	WHERE source_file = ?
	  AND TRIM(translation_text) <> ''
	  AND TRIM(translator_name) <> ''
	  AND translator_name NOT LIKE 'ai-draft%'
	ORDER BY unit_id
	LIMIT 12
`);

let batchNo = 0;
const batches = [];
for (const [file, items] of byFile) {
	for (let i = 0; i < items.length; i += batchSize) batches.push({ file, items: items.slice(i, i + batchSize) });
}

for (const batch of batches) {
	batchNo++;
	const refs = refStmt.all(batch.file);
	const payload = [
		...refs.map((r) => ({ ...r, speaker: r.speaker || '', needs_translation: false })),
		...batch.items.map((i) => ({
			unit_id: i.rep.unit_id,
			category: i.rep.category,
			field_path: i.rep.field_path,
			speaker: i.rep.speaker || '',
			original_text: i.jp,
			translation_text: '',
			needs_translation: true
		}))
	];
	log(`batch ${batchNo}/${batches.length}: ${batch.items.length} texts (${batch.file}), ${refs.length} refs`);

	let draftParsed;
	try {
		draftParsed = parseItems(await callModel(DRAFT_MODEL, client.buildPrompt(guidelines, payload), `draft ${batchNo}`));
	} catch (error) {
		log(`batch ${batchNo} draft failed: ${error.message}`);
		stats.failed += batch.items.length;
		continue;
	}

	const drafts = new Map();
	for (const row of draftParsed) {
		const id = String(row?.unit_id ?? '');
		const text = client.readTranslationText(row);
		if (text && text.trim()) drafts.set(id, text);
	}

	const reviewRows = [];
	for (const item of batch.items) {
		const draft = drafts.get(item.rep.unit_id);
		if (!draft) {
			stats.failed++;
			stats.failedUnits.push({ unit_id: item.rep.unit_id, reason: 'no draft returned' });
			continue;
		}
		reviewRows.push({
			unit_id: item.rep.unit_id,
			category: item.rep.category,
			field_path: item.rep.field_path,
			speaker: item.rep.speaker || '',
			original_text: item.jp,
			draft_translation: draft
		});
	}

	let finalText = new Map(reviewRows.map((r) => [r.unit_id, r.draft_translation]));
	if (!noReview && reviewRows.length) {
		try {
			const reviewed = parseItems(await callModel(REVIEW_MODEL, buildReviewPrompt(guidelines, reviewRows), `review ${batchNo}`));
			for (const row of reviewed) {
				const id = String(row?.unit_id ?? '');
				const text = client.readTranslationText(row);
				if (text && text.trim()) finalText.set(id, text);
			}
			stats.reviewed += reviewRows.length;
		} catch (error) {
			log(`batch ${batchNo} review failed (keeping drafts): ${error.message}`);
		}
	}

	// Validate per unit, normalize, and collect gate failures for repair.
	const repairs = [];
	const accepted = [];
	for (const item of batch.items) {
		const raw = finalText.get(item.rep.unit_id);
		if (!raw) continue;
		const normalized = normalizeCandidate(item.jp, raw);
		for (const unit of item.units) {
			const text = normalizeCandidate(unit.original_text, normalized);
			const check = validateUnit(unit, text);
			if (check.ok) accepted.push({ unit, text });
			else repairs.push({ unit, raw: normalized, errors: check.errors, jp: item.jp });
		}
	}

	let repairRows = repairs.map((r) => ({
		unit_id: r.unit.unit_id,
		category: r.unit.category,
		field_path: r.unit.field_path,
		speaker: r.unit.speaker || '',
		original_text: r.jp,
		translation_text: r.raw,
		gate_errors: r.errors
	}));

	for (let attempt = 1; attempt <= 2 && repairRows.length; attempt++) {
		log(`batch ${batchNo}: repairing ${repairRows.length} units (attempt ${attempt})`);
		let fixed;
		try {
			fixed = parseItems(await callModel(DRAFT_MODEL, buildRepairPrompt(repairRows), `repair ${batchNo}.${attempt}`));
		} catch (error) {
			log(`batch ${batchNo} repair failed: ${error.message}`);
			break;
		}
		const fixedById = new Map();
		for (const row of fixed) fixedById.set(String(row?.unit_id ?? ''), client.readTranslationText(row));
		const still = [];
		for (const row of repairRows) {
			const candidate = fixedById.get(row.unit_id);
			if (!candidate) { still.push(row); continue; }
			const unit = repairs.find((r) => r.unit.unit_id === row.unit_id)?.unit;
			if (!unit) continue;
			const text = normalizeCandidate(unit.original_text, candidate);
			const check = validateUnit(unit, text);
			if (check.ok) {
				accepted.push({ unit, text });
				stats.repaired++;
			} else {
				still.push({ ...row, translation_text: text, gate_errors: check.errors });
			}
		}
		repairRows = still;
	}

	for (const row of repairRows) stats.failedUnits.push({ unit_id: row.unit_id, reason: row.gate_errors.join('; ') });

	for (const entry of accepted) {
		try {
			if (writeAi(entry.unit, entry.text)) stats.ai++;
		} catch (error) {
			stats.failed++;
			stats.failedUnits.push({ unit_id: entry.unit.unit_id, reason: `write: ${error.message}` });
		}
	}
}

// --- report -----------------------------------------------------------------
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
const usageReport = Object.fromEntries([...usage].map(([model, entry]) => [model, { ...entry, usd: Number(costOf(model, entry).toFixed(4)) }]));
const report = {
	at: new Date().toISOString(),
	elapsed_seconds: Number(elapsed),
	models: { draft: DRAFT_MODEL, review: REVIEW_MODEL },
	stats,
	usage: usageReport,
	estimated_usd: Number(spentUsd().toFixed(4))
};
console.log(JSON.stringify(report, null, 2));
try {
	mkdirSync(path.join(root, 'backups'), { recursive: true });
	writeFileSync(path.join(root, 'backups', `claude-run-${stamp}.json`), JSON.stringify(report, null, 2));
} catch {}
process.exit(stats.failed ? 1 : 0);
