#!/usr/bin/env node
/**
 * Convert English sibling renderings to Onee-san / Onii-san.
 *
 * Scope: rows whose Japanese source contains `お姉さん` / `おねえさん` /
 * `お姉様` / `おねえさま` or the corresponding `お兄さん` / `おにいさん` /
 * `お兄様` / `おにいさま`, and whose English translation contains an English
 * sibling phrase such as "big sister", "older brother", or "big sis".
 *
 * `姉` / `兄` remain English. Rows with gated forms such as `お姉ちゃん` are
 * skipped and reported instead of guessed.
 *
 * Casing is preserved from the English term (lowercase stays lowercase,
 * capitalized stays capitalized). When a bare `a` / `A` immediately precedes
 * the term, it becomes `an` / `An` because Onee/Onii begins with a vowel sound.
 *
 * Usage:
 *   node --experimental-sqlite scripts/apply_onee_onii_san.mjs [--db PATH] [--report PATH] [--apply] [--allow-skipped]
 *
 * Without --apply the script only writes a dry-run report. Gated forms are
 * reported as skipped so they are not accidentally rendered as -san. Pass
 * --allow-skipped to apply the non-gated rows while leaving those rows alone.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let reportPath = '';
let apply = false;
let allowSkipped = false;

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
	} else if (arg === '--allow-skipped') {
		allowSkipped = true;
	} else {
		fail(`unknown argument: ${arg}`);
	}
}

if (!reportPath) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	reportPath = `backups/onee-onii-san-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

// Keep the internal separator to spaces or a hyphen. Do not consume newlines
// inside a term, since that would change line formatting.
const TERM_RE = /(?<![A-Za-z])(big(?:-| +)sisters?|older(?:-| +)sisters?|big(?:-| +)brothers?|older(?:-| +)brothers?|big(?:-| +)sis|eldest(?:-| +)sisters?)(?![A-Za-z])/gi;

function getSourceInfo(original) {
	return {
		hasOneeSama: /お姉様|お姉さま|おねえさま|おねえ様/.test(original),
		hasOniiSama: /お兄様|お兄さま|おにいさま|おにい様/.test(original),
		hasOneeSan: /お姉さん|おねえさん/.test(original),
		hasOniiSan: /お兄さん|おにいさん/.test(original),
		hasGated: /お姉ちゃん|おねえちゃ|お兄ちゃん|おにいちゃ/.test(original),
	};
}

function resolveSource(info, gender) {
	if (info.hasGated) return { error: 'gated-form' };
	const sama = gender === 'sister' ? info.hasOneeSama : info.hasOniiSama;
	const san = gender === 'sister' ? info.hasOneeSan : info.hasOniiSan;
	if (sama && san) return { error: `both-sama-and-san-${gender}` };
	if (!sama && !san) return { error: `no-${gender}-source` };
	return { level: sama ? 'sama' : 'san' };
}

function termInfo(term) {
	const norm = term.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
	const gender = norm.includes('brother') ? 'brother' : 'sister';
	const plural = /(?:sisters|brothers)$/.test(norm);
	return { norm, gender, plural };
}

function matchCase(term, base) {
	const letters = term.replace(/[^A-Za-z]/g, '');
	if (letters && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) {
		return base.toUpperCase();
	}
	if (term[0] === term[0].toUpperCase() && term[0] !== term[0].toLowerCase()) {
		return base[0].toUpperCase() + base.slice(1);
	}
	return base;
}

function articleEdit(text, termStart) {
	const prefix = text.slice(0, termStart);
	const match = /(^|[^A-Za-z])([Aa])(\s+)$/.exec(prefix);
	if (!match) return null;
	const article = match[2];
	const start = termStart - match[0].length + match[1].length;
	return {
		start,
		end: start + 1,
		text: article === 'a' ? 'an' : 'An',
	};
}

function isTitleLike(unitId, text) {
	if (/:name$|:title$|:placeName$/.test(unitId)) return true;
	if (unitId.includes(':ConditionDescription:') || unitId.endsWith(':displayConditionDescription')) {
		return true;
	}
	return /^\s*Play\s+["“].*["”]\.?\s*$/s.test(text);
}

function buildChange(row) {
	const text = row.translation_text ?? '';
	const original = row.original_text ?? '';
	const info = getSourceInfo(original);
	const edits = [];
	const replacements = [];
	const errors = [];

	for (const match of text.matchAll(TERM_RE)) {
		const { norm, gender, plural } = termInfo(match[0]);
		const source = resolveSource(info, gender);
		if (source.error) {
			errors.push({
				term: match[0],
				index: match.index,
				error: source.error,
			});
			continue;
		}
		const root = gender === 'sister' ? 'onee' : 'onii';
		const base = `${root}-${source.level}${plural ? 's' : ''}`;
		// "eldest sister" carries a useful modifier; replace only the sibling
		// noun so the result is "eldest onee-san", not just "onee-san".
		const replacement = /^eldest(?:\s|-)/i.test(norm)
			? match[0].replace(/(sisters?)$/i, (suffix) => matchCase(suffix, base))
			: matchCase(match[0], base);
		edits.push({
			start: match.index,
			end: match.index + match[0].length,
			text: replacement,
			kind: 'term',
		});

		const article = articleEdit(text, match.index);
		if (article) edits.push({ ...article, kind: 'article' });

		replacements.push({
			old: match[0],
			new: replacement,
			normalized: norm,
			gender,
			plural,
			source_level: source.level,
			article_corrected: Boolean(article),
			index: match.index,
		});
	}

	if (errors.length > 0) {
		return { errors, replacements: [], after: text, edits: [] };
	}

	edits.sort((a, b) => b.start - a.start || b.end - a.end);
	let after = text;
	for (const edit of edits) {
		after = after.slice(0, edit.start) + edit.text + after.slice(edit.end);
	}

	return { errors: [], replacements, after, edits };
}

function countRemaining(text) {
	return [...text.matchAll(TERM_RE)].length;
}

const db = new DatabaseSync(dbPath, { readOnly: !apply });
db.exec('PRAGMA busy_timeout=60000');

const report = {
	db: dbPath,
	apply,
	allow_skipped: allowSkipped,
	generated_at: new Date().toISOString(),
	rules: {
		sources: {
			onee_san: ['お姉さん', 'おねえさん'],
			onii_san: ['お兄さん', 'おにいさん'],
			onee_sama: ['お姉様', 'お姉さま', 'おねえさま', 'おねえ様'],
			onii_sama: ['お兄様', 'お兄さま', 'おにいさま', 'おにい様'],
			gated_skipped: ['お姉ちゃん', 'おねえちゃ', 'お兄ちゃん', 'おにいちゃ'],
		},
		mapping: {
			sister: 'onee-san / onee-sama; plural onee-sans',
			brother: 'onii-san / onii-sama; plural onii-sans',
			case: 'preserve English term case',
			article: 'bare a/A immediately before the term -> an/An',
			english_kept: '姉 / 兄 stay older/big sister/brother',
		},
	},
	totals: {
		rows_scanned: 0,
		rows_with_terms: 0,
		term_occurrences: 0,
		rows_changed: 0,
		occurrences_changed: 0,
		skipped_rows: 0,
		errors: 0,
	},
	by_term: {},
	by_source: {},
	by_gender: {},
	skipped: [],
	changes: [],
	verification: {},
};

const selectRows = db.prepare(`
	SELECT unit_id, source_type, category, source_file, line_no, speaker,
	       original_text, translation_text
	FROM translation_units
	WHERE original_text LIKE '%お姉%'
	   OR original_text LIKE '%おねえ%'
	   OR original_text LIKE '%お兄%'
	   OR original_text LIKE '%おにい%'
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
		if (countRemaining(text) === 0) continue;

		report.totals.rows_with_terms += 1;
		const result = buildChange(row);

		if (result.errors.length > 0) {
			report.totals.skipped_rows += 1;
			report.skipped.push({
				unit_id: row.unit_id,
				original_text: row.original_text,
				translation_text: text,
				errors: result.errors,
			});
			continue;
		}

		const oldTerms = result.replacements.map((replacement) => replacement.old);
		for (const oldTerm of oldTerms) {
			report.totals.term_occurrences += 1;
			report.by_term[oldTerm] = (report.by_term[oldTerm] ?? 0) + 1;
		}
		for (const replacement of result.replacements) {
			const key = `${replacement.gender}:${replacement.source_level}`;
			report.by_source[key] = (report.by_source[key] ?? 0) + 1;
			report.by_gender[replacement.gender] = (report.by_gender[replacement.gender] ?? 0) + 1;
		}

		if (result.replacements.length === 0) continue;
		if (result.after === text) continue;

		const remaining = countRemaining(result.after);
		if (remaining > 0) {
			throw new Error(
				`verification failed for ${row.unit_id}: ${remaining} English sibling term(s) remain after conversion`
			);
		}

		report.totals.rows_changed += 1;
		report.totals.occurrences_changed += result.replacements.length;
		report.changes.push({
			unit_id: row.unit_id,
			source_type: row.source_type,
			category: row.category,
			source_file: row.source_file,
			line_no: row.line_no,
			speaker: row.speaker,
			title_like: isTitleLike(row.unit_id, text),
			original_text: row.original_text,
			before: text,
			after: result.after,
			replacements: result.replacements,
		});

		if (apply) update.run(result.after, row.unit_id);
	}

	const skippedTerms = report.skipped.reduce((sum, row) => sum + row.errors.length, 0);

	if (apply) {
		if (report.totals.skipped_rows > 0 && !allowSkipped) {
			throw new Error(
				`refusing to apply with ${report.totals.skipped_rows} skipped row(s); pass --allow-skipped to apply the rest`
			);
		}

		for (const change of report.changes) {
			const stored = selectText.get(change.unit_id)?.translation_text ?? '';
			if (stored !== change.after) {
				throw new Error(`verification failed for ${change.unit_id}: stored text differs`);
			}
		}

		let remaining = 0;
		for (const row of selectRows.all()) {
			remaining += countRemaining(row.translation_text ?? '');
		}
		if (remaining !== skippedTerms) {
			throw new Error(
				`verification failed: ${remaining} English sibling term(s) remain; expected ${skippedTerms} in skipped rows`
			);
		}
		report.verification = {
			remaining_terms: remaining,
			skipped_terms: skippedTerms,
			checked_rows: report.changes.length,
		};
		db.exec('COMMIT');
	} else {
		report.verification = {
			remaining_terms: skippedTerms,
			skipped_terms: skippedTerms,
			checked_rows: report.changes.length,
		};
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
console.log(`scanned: ${report.totals.rows_scanned} rows; with terms: ${report.totals.rows_with_terms}; terms: ${report.totals.term_occurrences}`);
console.log(`skipped: ${report.totals.skipped_rows}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
