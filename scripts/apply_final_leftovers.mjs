#!/usr/bin/env node
/**
 * Final sibling-term cleanup pass.
 *
 * Applies reviewed substring replacements to the last 13 rows that still used
 * English sibling words or an un-hyphenated Onee-chan. Replacements are scoped
 * to a single unit_id and preserve all existing line breaks/formatting.
 *
 * Usage:
 *   node scripts/apply_final_leftovers.mjs [--db PATH] [--map PATH] [--report PATH] [--apply]
 *
 * Without --apply the script only reports what it would change.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let mapPath = 'scripts/final_leftover_overrides.json';
let reportPath = '';
let apply = false;
let allowNoSibling = false;

for (let i = 0; i < argv.length; i += 1) {
	const arg = argv[i];
	if (arg === '--db') {
		dbPath = argv[++i];
		if (!dbPath) fail('--db needs a path');
	} else if (arg === '--map') {
		mapPath = argv[++i];
		if (!mapPath) fail('--map needs a path');
	} else if (arg === '--report') {
		reportPath = argv[++i];
		if (!reportPath) fail('--report needs a path');
	} else if (arg === '--apply') {
		apply = true;
	} else if (arg === '--allow-no-sibling') {
		allowNoSibling = true;
	} else {
		fail(`unknown argument: ${arg}`);
	}
}

if (!reportPath) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	reportPath = `backups/final-leftovers-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

function hasSiblingTerm(text) {
	return /onee-?ch+a+n|onii-?ch+a+n|imouto|otouto/i.test(text);
}

const map = JSON.parse(readFileSync(mapPath, 'utf8'));
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout=60000');

const report = {
	db: dbPath,
	map: mapPath,
	apply,
	totals: {
		rows: 0,
		replacements: 0,
		changed: 0,
		skippedSame: 0,
		missing: 0,
		bad: 0,
	},
	missing: [],
	bad: [],
	changes: [],
};

const selectRow = db.prepare(`
	SELECT unit_id, source_type, category, source_file, line_no, field_path,
	       speaker, original_text, translation_text
	FROM translation_units WHERE unit_id = ?
`);

const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, updated_at = datetime('now')
	WHERE unit_id = ?
`);

try {
	if (apply) db.exec('BEGIN IMMEDIATE');

	for (const [unitId, replacements] of Object.entries(map)) {
		report.totals.rows += 1;
		report.totals.replacements += replacements.length;

		const row = selectRow.get(unitId);
		if (!row) {
			report.totals.missing += 1;
			report.missing.push({ unit_id: unitId });
			continue;
		}

		let after = row.translation_text ?? '';
		for (const [oldText, newText] of replacements) {
			if (!after.includes(oldText)) {
				report.totals.bad += 1;
				report.bad.push({ unit_id: unitId, reason: 'missing-text', oldText });
				break;
			}
			after = after.replaceAll(oldText, newText);
		}

		if (!allowNoSibling && !hasSiblingTerm(after)) {
			report.totals.bad += 1;
			report.bad.push({ unit_id: unitId, reason: 'no-sibling-term', after });
			continue;
		}

		if (after === row.translation_text) {
			report.totals.skippedSame += 1;
			continue;
		}

		report.totals.changed += 1;
		report.changes.push({
			unit_id: unitId,
			source_type: row.source_type,
			category: row.category,
			source_file: row.source_file,
			speaker: row.speaker,
			before: row.translation_text,
			after,
		});
		if (apply) update.run(after, unitId);
	}

	if (apply && (report.totals.missing > 0 || report.totals.bad > 0)) {
		throw new Error(
			`refusing to apply: ${report.totals.missing} missing, ${report.totals.bad} bad`
		);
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
console.log(`rows: ${report.totals.rows}; replacements: ${report.totals.replacements}`);
console.log(`missing: ${report.totals.missing}; bad: ${report.totals.bad}; unchanged: ${report.totals.skippedSame}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
