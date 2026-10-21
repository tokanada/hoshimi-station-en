#!/usr/bin/env node
/**
 * Non-Chisa sibling-term rewrite pass.
 *
 * Applies a reviewed map of explicit translation rewrites for rows where the
 * Japanese source uses お兄ちゃん / お姉ちゃん / 妹 / 弟 but the existing English
 * used a name, pronoun, or omitted the term.
 *
 * Map shape:
 *   {
 *     "overrides":    { unit_id: text, ... },
 *     "held":         { unit_id: text, ... },
 *     "chisa_imouto": { unit_id: text, ... }
 *   }
 *
 * Usage:
 *   node scripts/apply_nonchisa_sibling.mjs [--db PATH] [--map PATH] [--report PATH] [--apply]
 *
 * Without --apply the script only reports what it would change.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let mapPath = 'scripts/nonchisa_sibling_overrides.json';
let reportPath = '';
let apply = false;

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
	} else {
		fail(`unknown argument: ${arg}`);
	}
}

if (!reportPath) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	reportPath = `backups/nonchisa-sibling-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

function hasSiblingTerm(text) {
	return /onee-?ch+a+n|onii-?ch+a+n|imouto|otouto/i.test(text);
}

const map = JSON.parse(readFileSync(mapPath, 'utf8'));
const groups = {
	overrides: map.overrides ?? {},
	held: map.held ?? {},
	chisa_imouto: map.chisa_imouto ?? {},
};

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout=60000');

const report = {
	db: dbPath,
	map: mapPath,
	apply,
	totals: {
		overrides: 0,
		held: 0,
		chisa_imouto: 0,
		changed: 0,
		skippedSame: 0,
		missing: 0,
		bad: 0,
		duplicate: 0,
	},
	missing: [],
	bad: [],
	duplicates: [],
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

const seen = new Set();

function addChange(group, row, before, after) {
	if (after === before) {
		report.totals.skippedSame += 1;
		return;
	}
	report.totals.changed += 1;
	report.changes.push({
		unit_id: row.unit_id,
		kind: group,
		source_type: row.source_type,
		category: row.category,
		source_file: row.source_file,
		speaker: row.speaker,
		before,
		after,
	});
	if (apply) update.run(after, row.unit_id);
}

try {
	if (apply) db.exec('BEGIN IMMEDIATE');

	for (const [group, entries] of Object.entries(groups)) {
		for (const [unitId, after] of Object.entries(entries)) {
			report.totals[group] += 1;

			if (seen.has(unitId)) {
				report.totals.duplicate += 1;
				report.duplicates.push({ unit_id: unitId, group });
				continue;
			}
			seen.add(unitId);

			if (typeof after !== 'string' || after.length === 0) {
				report.totals.bad += 1;
				report.bad.push({ unit_id: unitId, group, reason: 'empty-after' });
				continue;
			}
			if (after.includes('\n') || after.includes('\r')) {
				report.totals.bad += 1;
				report.bad.push({ unit_id: unitId, group, reason: 'actual-newline', after });
				continue;
			}
			if (!hasSiblingTerm(after)) {
				report.totals.bad += 1;
				report.bad.push({ unit_id: unitId, group, reason: 'no-sibling-term', after });
				continue;
			}

			const row = selectRow.get(unitId);
			if (!row) {
				report.totals.missing += 1;
				report.missing.push({ unit_id: unitId, group, after });
				continue;
			}

			addChange(group, row, row.translation_text ?? '', after);
		}
	}

	if (apply && (report.totals.missing > 0 || report.totals.bad > 0 || report.totals.duplicate > 0)) {
		throw new Error(
			`refusing to apply: ${report.totals.missing} missing, ` +
			`${report.totals.bad} bad, ${report.totals.duplicate} duplicate`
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
console.log(`groups: overrides ${report.totals.overrides}, held ${report.totals.held}, chisa_imouto ${report.totals.chisa_imouto}`);
console.log(`missing: ${report.totals.missing}; bad: ${report.totals.bad}; duplicate: ${report.totals.duplicate}; unchanged: ${report.totals.skippedSame}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
