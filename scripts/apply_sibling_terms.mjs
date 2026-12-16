#!/usr/bin/env node
/**
 * Source-gated sibling-term migration.
 *
 * Replaces explicit English sibling words only when the Japanese source uses
 * one of the four familiar forms:
 *
 *   お兄ちゃん -> Onii-chan
 *   お姉ちゃん -> Onee-chan
 *   妹         -> Imouto
 *   弟         -> Otouto
 *
 * Compound words (姉妹, 兄妹, 兄弟, 弟子, ...) are not triggers. Rows that
 * contain more than one trigger, a plural, an opposite sibling term, or a known
 * non-family/proper use are held for the edge-case pass instead of guessed at.
 *
 * Usage:
 *   node scripts/apply_sibling_terms.mjs [--db PATH] [--report PATH] [--apply]
 *
 * Without --apply the script only reports what it would change.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let reportPath = '';
let apply = false;

for (let i = 0; i < argv.length; i += 1) {
	const arg = argv[i];
	if (arg === '--db') {
		dbPath = argv[++i];
		if (!dbPath) fail('--db needs a path');
	} else if (arg === '--report') {
		reportPath = argv[++i];
		if (!reportPath) fail('--report needs a path');
	} else if (arg === '--apply') {
		apply = true;
	} else {
		fail(`unknown argument: ${arg}`);
	}
}

if (!reportPath) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	reportPath = `backups/sibling-terms-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

function stripAll(text, pieces) {
	let out = text;
	for (const piece of pieces) out = out.split(piece).join('');
	return out;
}

function hasImoutoTrigger(original) {
	// 妹弟子 must be removed before 弟子, and the sibling compounds before 妹.
	const stripped = stripAll(original, [
		'妹弟子',
		'姉妹',
		'兄妹',
		'妹分',
		'妹キャラ',
		'妹系',
	]);
	return stripped.includes('妹');
}

function hasOtoutoTrigger(original) {
	// 弟弟子 must be removed before 弟子, and 兄弟 before 弟.
	const stripped = stripAll(original, [
		'弟弟子',
		'弟子',
		'兄弟',
		'従弟',
		'義弟',
		'弟分',
		'弟キャラ',
		'弟系',
	]);
	return stripped.includes('弟');
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPhraseRegex(phrases, flags) {
	const sorted = [...phrases].sort((a, b) => b.length - a.length || a.localeCompare(b));
	return new RegExp(`\\b(?:${sorted.map(escapeRegExp).join('|')})\\b`, flags);
}

const CONFIG = {
	onii: {
		label: 'お兄ちゃん',
		replacement: 'Onii-chan',
		phrases: ['big brother', 'older brother', 'big-brother', 'older-brother', 'brother', 'big bro', 'bro'],
		opposite: buildPhraseRegex(['little brother', 'younger brother', 'little-brother', 'younger-brother'], 'i'),
	},
	onee: {
		label: 'お姉ちゃん',
		replacement: 'Onee-chan',
		phrases: ['big sister', 'older sister', 'big-sister', 'older-sister', 'sister', 'big sis', 'sis'],
		opposite: buildPhraseRegex(['little sister', 'younger sister', 'little-sister', 'younger-sister'], 'i'),
	},
	imouto: {
		label: '妹',
		replacement: 'Imouto',
		phrases: ['little sister', 'younger sister', 'little-sister', 'younger-sister', 'sister'],
		opposite: buildPhraseRegex(['big sister', 'older sister', 'big-sister', 'older-sister'], 'i'),
	},
	otouto: {
		label: '弟',
		replacement: 'Otouto',
		phrases: ['little brother', 'younger brother', 'little-brother', 'younger-brother', 'brother'],
		opposite: buildPhraseRegex(['big brother', 'older brother', 'big-brother', 'older-brother'], 'i'),
	},
};

for (const config of Object.values(CONFIG)) {
	config.test = buildPhraseRegex(config.phrases, 'i');
	config.replace = buildPhraseRegex(config.phrases, 'gi');
}

const PROTECTED = [
	{ re: /\bSISTERS?\b/, reason: 'brand' },
	{ re: /\b(?:big|older|little|younger)[- ]sister (?:figure|type|position|role|category|character|spot|power)\b/i, reason: 'role' },
	{ re: /\bsister (?:city|unit|idols?|team|group|brand)\b/i, reason: 'role' },
	{ re: /\b(?:brother|sister) complex\b/i, reason: 'meta' },
	{ re: /\b(?:brocon|bro-con|siscon|sis-con)\b/i, reason: 'meta' },
	{ re: /\b(?:step|half|foster|adoptive)[- ]?(?:sister|brother)\b/i, reason: 'family-law' },
	{ re: /\b(?:sister|brother)-in-law\b/i, reason: 'family-law' },
	{ re: /\b(?:little|big)[- ]sister maid cafe\b/i, reason: 'proper' },
	{ re: /\bpresent for my sister\b/i, reason: 'proper' },
];

const PLURAL = /\b(?:big\s+|older\s+|little\s+|younger\s+)?(?:brothers|sisters)\b|\bbros\b/i;

function preserveCase(matched, replacement) {
	const letters = [...matched].filter((ch) => /\p{L}/u.test(ch));
	if (letters.length > 0 && letters.every((ch) => ch === ch.toUpperCase())) {
		return replacement.toUpperCase();
	}
	if (/^\p{Lu}/u.test(matched)) {
		return replacement[0].toUpperCase() + replacement.slice(1);
	}
	return replacement.toLowerCase();
}

function fixArticles(text) {
	// All four terms begin with a vowel sound in English, so they take "an".
	return text.replace(/\b(a|an)(\s+)(onii-chan|onee-chan|imouto|otouto)\b/gi, (match, article, whitespace, term) => {
		const fixedArticle = /^\p{Lu}/u.test(article) ? 'An' : 'an';
		return fixedArticle + whitespace + term;
	});
}

function makeChange(trigger, before) {
	const config = CONFIG[trigger];
	const after = before.replace(config.replace, (matched) => preserveCase(matched, config.replacement));
	return fixArticles(after);
}

function classify(row) {
	const original = row.original_text || '';
	const before = row.translation_text || '';

	const triggers = [];
	if (original.includes('お兄ちゃん')) triggers.push('onii');
	if (original.includes('お姉ちゃん')) triggers.push('onee');
	if (hasImoutoTrigger(original)) triggers.push('imouto');
	if (hasOtoutoTrigger(original)) triggers.push('otouto');

	if (triggers.length === 0) return null;

	if (triggers.length > 1) {
		return { action: 'hold', trigger: triggers.join('+'), reason: 'multi-trigger', before };
	}

	const trigger = triggers[0];

	if (trigger === 'onee' && original.includes('姉妹')) {
		return { action: 'hold', trigger, reason: 'onee+姉妹', before };
	}
	if (trigger === 'imouto' && (original.includes('姉妹') || original.includes('兄妹'))) {
		return { action: 'hold', trigger, reason: 'imouto+sibling-compound', before };
	}
	if (trigger === 'otouto' && original.includes('兄弟')) {
		return { action: 'hold', trigger, reason: 'otouto+兄弟', before };
	}
	if (!before.trim()) {
		return { action: 'skip', trigger, reason: 'empty-translation', before };
	}

	for (const protectedRule of PROTECTED) {
		if (protectedRule.re.test(before)) {
			return { action: 'hold', trigger, reason: `protected:${protectedRule.reason}`, before };
		}
	}

	if (PLURAL.test(before)) {
		return { action: 'hold', trigger, reason: 'plural', before };
	}

	const config = CONFIG[trigger];
	if (config.opposite.test(before)) {
		return { action: 'hold', trigger, reason: 'opposite-term', before };
	}
	if (!config.test.test(before)) {
		return { action: 'skip', trigger, reason: 'no-english-term', before };
	}

	const after = makeChange(trigger, before);
	if (after === before) {
		return { action: 'skip', trigger, reason: 'no-change', before };
	}
	return { action: 'change', trigger, reason: 'changed', before, after };
}

const db = new DatabaseSync(dbPath, { readOnly: !apply });
db.exec('PRAGMA busy_timeout=60000');

const rows = db
	.prepare(`
		SELECT unit_id, source_type, category, source_file, speaker, original_text, translation_text
		FROM translation_units
		WHERE translation_text <> ''
		ORDER BY source_type, category, source_file, unit_id
	`)
	.all();

const report = {
	generatedAt: new Date().toISOString(),
	db: dbPath,
	apply,
	totals: {
		scanned: rows.length,
		trigger: 0,
		changed: 0,
		held: 0,
		skipped: 0,
	},
	byTrigger: {},
	byReason: {},
	changes: [],
	held: [],
	skipped: [],
};

const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, updated_at = datetime('now')
	WHERE unit_id = ?
`);

function bump(map, key) {
	map[key] = (map[key] || 0) + 1;
}

try {
	if (apply) db.exec('BEGIN IMMEDIATE');

	for (const row of rows) {
		const result = classify(row);
		if (!result) continue;

		report.totals.trigger += 1;
		report.byTrigger[result.trigger] = (report.byTrigger[result.trigger] || 0) + 1;

		if (result.action === 'change') {
			report.totals.changed += 1;
			report.byReason.changed = (report.byReason.changed || 0) + 1;
			report.changes.push({
				unit_id: row.unit_id,
				source_type: row.source_type,
				category: row.category,
				source_file: row.source_file,
				speaker: row.speaker,
				trigger: result.trigger,
				before: result.before,
				after: result.after,
			});
			if (apply) update.run(result.after, row.unit_id);
			continue;
		}

		if (result.action === 'hold') {
			report.totals.held += 1;
			bump(report.byReason, result.reason);
			report.held.push({
				unit_id: row.unit_id,
				source_type: row.source_type,
				category: row.category,
				source_file: row.source_file,
				speaker: row.speaker,
				trigger: result.trigger,
				reason: result.reason,
				before: result.before,
				original: row.original_text,
			});
			continue;
		}

		report.totals.skipped += 1;
		bump(report.byReason, result.reason);
		report.skipped.push({
			unit_id: row.unit_id,
			source_type: row.source_type,
			category: row.category,
			source_file: row.source_file,
			speaker: row.speaker,
			trigger: result.trigger,
			reason: result.reason,
			before: result.before,
			original: row.original_text,
		});
	}

	if (apply) db.exec('COMMIT');
} catch (error) {
	if (apply) {
		try { db.exec('ROLLBACK'); } catch {}
	}
	throw error;
}

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

console.log(`${apply ? 'changed' : 'would change'}: ${report.totals.changed}`);
console.log(`trigger rows: ${report.totals.trigger}`);
console.log(`held for edge-case pass: ${report.totals.held}`);
console.log(`skipped: ${report.totals.skipped}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');
db.close();
