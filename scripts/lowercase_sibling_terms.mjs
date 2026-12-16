#!/usr/bin/env node
/**
 * Lowercase mid-sentence sibling terms.
 *
 * Sibling address terms are not proper nouns. This script lowercases them only
 * when they are mid-sentence, while preserving:
 *   - sentence starts (including after sentence punctuation)
 *   - title/name/UI fields
 *   - parenthetical sentence starts such as `（Onee-chan...`
 *   - quoted sentence starts / quoted utterances
 *   - leading dialogue dashes such as `――Onee-chan!`
 *
 * Ellipses do not start a new sentence for this rule, so `Ah... Onee-chan`
 * becomes `Ah... onee-chan`. Inline dashes are treated the same way.
 *
 * Usage:
 *   node --experimental-sqlite scripts/lowercase_sibling_terms.mjs [--db PATH] [--report PATH] [--apply]
 *
 * Without --apply the script only writes a dry-run report.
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
	reportPath = `backups/sibling-capitalization-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

const TERM = /(?<![A-Za-z])(Onii-chan|Onee-chan|Imouto|Otouto)(s|['’]s)?(?![A-Za-z])/gi;
const OPEN_Q = '"“\'‘「『（(';
const CLOSE_Q = '"”\'’」』）)]}';
const SENT_END = '.?!。！？';
const ELLIPSIS = '…';
const DASH = '—–―';
const COMMA = ',;:‚，、';
const PROTECTED = new Set([
	'sentence_start',
	'parenthetical_start',
	'leading_dash',
	'quote_start',
	'quote_review',
]);
const LOWER = new Set([
	'mid',
	'ellipsis',
	'dash',
	'line_continuation',
	'after_quote',
	'compound',
	'quote_fragment',
	'other',
]);

function prevNonWs(text, index) {
	let j = index - 1;
	while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j -= 1;
	return j;
}

function prevLineEnd(text, index) {
	let j = index - 1;
	while (j >= 0 && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
		j -= 1;
	}
	return j;
}

function literalNewlinePrefix(text, j) {
	if (j >= 3 && text.slice(j - 3, j + 1) === '\\r\\n') return j - 3;
	if (j >= 1 && text[j] === 'n' && text[j - 1] === '\\') return j - 1;
	return null;
}

function lineStartIndex(text, index) {
	let j = index - 1;
	while (j >= 0 && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
		j -= 1;
	}
	return j < 0;
}

function prevLineSig(text, j) {
	let k = j;
	while (k >= 0 && CLOSE_Q.includes(text[k])) k -= 1;
	if (k < 0) return { ch: '', seg: '' };
	return { ch: text[k], seg: text.slice(Math.max(0, k - 3), k + 1) };
}

function classify(text, match) {
	const i = match.index;
	const j = prevNonWs(text, i);
	if (j < 0) return ['sentence_start', 'start'];

	const literal = literalNewlinePrefix(text, j);
	if (literal !== null) {
		const k = prevLineEnd(text, literal);
		if (k < 0) return ['sentence_start', 'literal-line-start'];
		const { ch, seg } = prevLineSig(text, k);
		if (SENT_END.includes(ch)) return ['sentence_start', 'literal-line-after-sentence'];
		if (ch === ELLIPSIS || seg.endsWith('...')) return ['ellipsis', 'literal-line-after-ellipsis'];
		if (DASH.includes(ch) || seg.endsWith('--')) return ['line_continuation', 'literal-line-after-dash'];
		return ['line_continuation', 'literal-line-continuation'];
	}

	if (text[j] === '\r' || text[j] === '\n') {
		const k = prevLineEnd(text, j);
		if (k < 0) return ['sentence_start', 'line-start'];
		const { ch, seg } = prevLineSig(text, k);
		if (SENT_END.includes(ch)) return ['sentence_start', 'line-after-sentence'];
		if (ch === ELLIPSIS || seg.endsWith('...')) return ['ellipsis', 'line-after-ellipsis'];
		if (DASH.includes(ch) || seg.endsWith('--')) return ['line_continuation', 'line-after-dash'];
		return ['line_continuation', 'line-continuation'];
	}

	const ch = text[j];
	const before = text.slice(0, i).replace(/\s+$/u, '');

	if (ch === ELLIPSIS || before.endsWith('...') || before.endsWith('..')) {
		return ['ellipsis', 'ellipsis'];
	}
	if (SENT_END.includes(ch)) return ['sentence_start', 'after-sentence-punct'];

	if (OPEN_Q.includes(ch)) {
		if ((ch === '（' || ch === '(') && lineStartIndex(text, j)) {
			return ['parenthetical_start', 'paren-line-start'];
		}
		if (lineStartIndex(text, j)) return ['quote_start', 'quote-line-start'];
		const k = prevNonWs(text, j);
		if (k < 0) return ['quote_start', 'quote-after-start'];
		if (SENT_END.includes(text[k])) return ['quote_start', 'quote-after-sentence'];

		const rest = text.slice(i + match[0].length);
		let stop = rest.length;
		for (let n = 0; n < rest.length; n += 1) {
			if (CLOSE_Q.includes(rest[n])) {
				stop = n;
				break;
			}
		}
		const tail = rest.slice(0, stop);
		if (!/[\p{L}\p{N}]/u.test(tail)) return ['quote_fragment', 'quote-mid-fragment'];
		return ['quote_review', 'quote-mid-long'];
	}

	if (CLOSE_Q.includes(ch)) return ['after_quote', 'after-quote'];

	if (DASH.includes(ch) || before.endsWith('--')) {
		let dashStart = j;
		while (dashStart > 0 && '—–―-'.includes(text[dashStart - 1])) dashStart -= 1;
		if (lineStartIndex(text, dashStart)) return ['leading_dash', 'leading-dash'];
		return ['dash', 'inline-dash'];
	}

	if (COMMA.includes(ch)) return ['mid', 'comma'];
	if (ch === '~' || ch === '～') return ['mid', 'tilde'];
	if (ch === '-') return ['compound', 'hyphen'];
	if (/[\p{L}\p{N}]/u.test(ch) || ')]}'.includes(ch)) return ['mid', 'word'];
	return ['other', `char-${ch.codePointAt(0).toString(16).padStart(4, '0')}`];
}

function isTitleLike(unitId, text) {
	if (unitId.endsWith(':name') || unitId.endsWith(':title') || unitId.endsWith(':placeName')) {
		return true;
	}
	// Mission descriptions that are just a quoted mission title, e.g.
	// Play "My Imouto the Magical Girl"
	return /^\s*Play\s+["“].*["”]\.?\s*$/s.test(text);
}

function decide(unitId, text, match) {
	const [category, subcategory] = classify(text, match);
	if (isTitleLike(unitId, text)) return ['keep', 'title/name', category, subcategory];
	if (match[0][0] !== match[0][0].toUpperCase()) {
		return ['already_lower', category, category, subcategory];
	}
	if (PROTECTED.has(category)) return ['keep', category, category, subcategory];
	if (LOWER.has(category)) return ['lower', category, category, subcategory];
	return ['keep', 'quoted-utterance', category, subcategory];
}

function lowerFirst(value) {
	return value.charAt(0).toLowerCase() + value.slice(1);
}

function context(text, match, radius = 70) {
	const start = Math.max(0, match.index - radius);
	const end = Math.min(text.length, match.index + match[0].length + radius);
	return text.slice(start, end);
}

function analyze(unitId, text) {
	const counts = {};
	let lower = 0;
	for (const match of text.matchAll(TERM)) {
		const [action, reason] = decide(unitId, text, match);
		counts[action] = (counts[action] ?? 0) + 1;
		if (action === 'lower') lower += 1;
	}
	return { counts, lower };
}

const db = new DatabaseSync(dbPath, { readOnly: !apply });
db.exec('PRAGMA busy_timeout=60000');

const report = {
	db: dbPath,
	apply,
	generated_at: new Date().toISOString(),
	rules: {
		lowercase: [...LOWER],
		protected: [...PROTECTED, 'title/name', 'quoted-utterance'],
		title_like: 'unit ids ending :name/:title/:placeName; text matching Play "<title>"',
		ellipsis: 'lowercase after ellipsis by default',
	},
	totals: {
		rows_scanned: 0,
		term_occurrences: 0,
		rows_changed: 0,
		occurrences_changed: 0,
		protected_occurrences: 0,
		already_lower: 0,
		errors: 0,
	},
	by_action: {},
	by_category: {},
	changes: [],
	protected_samples: [],
	verification: {},
};

const selectRows = db.prepare(`
	SELECT unit_id, source_type, category, source_file, line_no, speaker,
	       translation_text
	FROM translation_units
	WHERE translation_text LIKE '%Onii-chan%'
	   OR translation_text LIKE '%Onee-chan%'
	   OR translation_text LIKE '%Imouto%'
	   OR translation_text LIKE '%Otouto%'
	ORDER BY unit_id
`);
const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, updated_at = datetime('now')
	WHERE unit_id = ?
`);
const selectText = db.prepare(`
	SELECT translation_text FROM translation_units WHERE unit_id = ?
`);

try {
	if (apply) db.exec('BEGIN IMMEDIATE');

	for (const row of selectRows.all()) {
		report.totals.rows_scanned += 1;
		const text = row.translation_text ?? '';
		let after = text;
		let delta = 0;
		const replacements = [];

		for (const match of text.matchAll(TERM)) {
			report.totals.term_occurrences += 1;
			const [action, reason, category, subcategory] = decide(row.unit_id, text, match);
			report.by_action[action] = (report.by_action[action] ?? 0) + 1;
			report.by_category[category] = (report.by_category[category] ?? 0) + 1;

			if (action === 'already_lower') {
				report.totals.already_lower += 1;
				continue;
			}
			if (action === 'keep') {
				report.totals.protected_occurrences += 1;
				if (report.protected_samples.length < 20) {
					report.protected_samples.push({
						unit_id: row.unit_id,
						term: match[0],
						reason,
						category,
						context: context(text, match),
					});
				}
				continue;
			}

			const replacement = lowerFirst(match[0]);
			const start = match.index + delta;
			const end = start + match[0].length;
			after = after.slice(0, start) + replacement + after.slice(end);
			delta += replacement.length - match[0].length;
			replacements.push({
				old: match[0],
				new: replacement,
				category,
				subcategory,
				index: match.index,
			});
		}

		if (replacements.length > 0) {
			report.totals.rows_changed += 1;
			report.totals.occurrences_changed += replacements.length;
			report.changes.push({
				unit_id: row.unit_id,
				source_type: row.source_type,
				category: row.category,
				source_file: row.source_file,
				line_no: row.line_no,
				speaker: row.speaker,
				before: text,
				after,
				replacements,
			});

			const remaining = analyze(row.unit_id, after);
			if (remaining.lower > 0) {
				throw new Error(
					`verification failed for ${row.unit_id}: ${remaining.lower} lowercase target(s) remain`
				);
			}

			if (apply) update.run(after, row.unit_id);
		}
	}

	if (apply) {
		// Verify every written row before committing.
		for (const change of report.changes) {
			const stored = selectText.get(change.unit_id)?.translation_text ?? '';
			if (stored !== change.after) {
				throw new Error(`verification failed for ${change.unit_id}: stored text differs`);
			}
		}

		// Re-scan the whole table inside the transaction. There should be no
		// remaining mid-sentence targets.
		let remaining = 0;
		for (const row of selectRows.all()) {
			remaining += analyze(row.unit_id, row.translation_text ?? '').lower;
		}
		if (remaining > 0) {
			throw new Error(`verification failed: ${remaining} mid-sentence target(s) remain`);
		}
		report.verification = { remaining_lower: remaining, checked_rows: report.changes.length };
		db.exec('COMMIT');
	} else {
		report.verification = { remaining_lower: 0, checked_rows: report.changes.length };
	}
} catch (error) {
	if (apply) {
		try { db.exec('ROLLBACK'); } catch {}
	}
	report.totals.errors += 1;
	mkdirSync(dirname(reportPath), { recursive: true });
	writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
	throw error;
}

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

console.log(`${apply ? 'changed' : 'would change'}: ${report.totals.occurrences_changed} occurrence(s) in ${report.totals.rows_changed} row(s)`);
console.log(`scanned: ${report.totals.rows_scanned} rows; terms: ${report.totals.term_occurrences}`);
console.log(`protected: ${report.totals.protected_occurrences}; already lower: ${report.totals.already_lower}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
