#!/usr/bin/env node
/**
 * Chisa Onee-chan rewrite pass.
 *
 * For every Chisa (白石千紗) row whose Japanese source contains お姉ちゃん,
 * make the English refer to Onee-chan even if the existing translation used
 * "Saki", a pronoun, "you", or omitted the term.
 *
 * The 288 target rows are split into:
 *   - 152 name rows handled automatically (Saki / Saki-chan -> Onee-chan)
 *   - 136 reviewed overrides in scripts/chisa_onee_overrides.json
 *
 * The map also carries split-line companion edits and seven elongated
 * Onii-chan / Onee-chan rows.
 *
 * Usage:
 *   node scripts/apply_chisa_onee_chan.mjs [--db PATH] [--map PATH] [--report PATH] [--apply]
 *
 * Without --apply the script only reports what it would change.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let mapPath = 'scripts/chisa_onee_overrides.json';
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
	reportPath = `backups/chisa-onee-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

function autoName(text) {
	if (!/\bsaki\b/i.test(text)) return null;
	return text
		.replace(/\bS-Saki(?:-chan)?\b/g, 'O-Onee-chan')
		.replace(/\bs-saki(?:-chan)?\b/g, 'o-onee-chan')
		.replace(/\bSaki-chan's\b/g, "Onee-chan's")
		.replace(/\bsaki-chan's\b/g, "onee-chan's")
		.replace(/\bSaki's\b/g, "Onee-chan's")
		.replace(/\bsaki's\b/g, "onee-chan's")
		.replace(/\bSaki-chan\b/g, 'Onee-chan')
		.replace(/\bsaki-chan\b/g, 'onee-chan')
		.replace(/\bSaki\b/g, 'Onee-chan')
		.replace(/\bsaki\b/g, 'onee-chan');
}

function hasOnee(text) {
	return /onee-?ch+a+n/i.test(text);
}

function oneeReplacement(after, before) {
	// Keep the original capitalization for an auto name replacement.
	if (/^[a-z]/.test(before.trim()) && /^[a-z]/.test(after.trim())) {
		return after.replace(/^Onee-chan/, 'onee-chan');
	}
	return after;
}

const map = JSON.parse(readFileSync(mapPath, 'utf8'));
const overrides = map.overrides ?? {};
const companions = map.companions ?? {};
const elongated = map.elongated ?? {};

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout=60000');

const rows = db.prepare(`
	SELECT unit_id, source_type, category, source_file, line_no, field_path,
	       speaker, original_text, translation_text
	FROM translation_units
	WHERE speaker = '白石千紗'
	  AND original_text LIKE '%お姉ちゃん%'
	  AND lower(translation_text) NOT LIKE '%onee-chan%'
	ORDER BY source_type, category, source_file, line_no, unit_id
`).all();

const targetIds = new Set(rows.map((row) => row.unit_id));
const report = {
	db: dbPath,
	map: mapPath,
	apply,
	totals: {
		targets: rows.length,
		auto: 0,
		overridden: 0,
		elongatedTargets: 0,
		companions: 0,
		elongatedExtras: 0,
		changed: 0,
		skippedSame: 0,
		missing: 0,
		bad: 0,
	},
	missing: [],
	bad: [],
	changes: [],
};

const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, updated_at = datetime('now')
	WHERE unit_id = ?
`);

function addChange(kind, row, before, after) {
	if (after === before) {
		report.totals.skippedSame += 1;
		return;
	}
	report.totals.changed += 1;
	report.changes.push({
		unit_id: row.unit_id,
		kind,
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

	for (const row of rows) {
		const before = row.translation_text ?? '';
		let after = null;
		let kind = null;

		if (row.unit_id in elongated) {
			after = elongated[row.unit_id];
			kind = 'target-elongated';
			report.totals.elongatedTargets += 1;
		} else if (row.unit_id in overrides) {
			after = overrides[row.unit_id];
			kind = 'target-override';
			report.totals.overridden += 1;
		} else {
			const auto = autoName(before);
			if (auto !== null) {
				after = oneeReplacement(auto, before);
				kind = 'target-auto';
				report.totals.auto += 1;
			}
		}

		if (after === null) {
			report.totals.missing += 1;
			report.missing.push({
				unit_id: row.unit_id,
				source_file: row.source_file,
				speaker: row.speaker,
				before,
			});
			continue;
		}

		if (!hasOnee(after)) {
			report.totals.bad += 1;
			report.bad.push({
				unit_id: row.unit_id,
				kind,
				before,
				after,
			});
			continue;
		}

		addChange(kind, row, before, after);
	}

	for (const [unitId, after] of Object.entries(companions)) {
		if (targetIds.has(unitId)) {
			report.bad.push({ unit_id: unitId, kind: 'companion-overlaps-target', before: '', after });
			report.totals.bad += 1;
			continue;
		}
		const row = db.prepare(`
			SELECT unit_id, source_type, category, source_file, line_no, field_path,
			       speaker, original_text, translation_text
			FROM translation_units WHERE unit_id = ?
		`).get(unitId);
		if (!row) {
			report.missing.push({ unit_id: unitId, kind: 'companion-missing', before: '', after });
			report.totals.missing += 1;
			continue;
		}
		report.totals.companions += 1;
		addChange('companion', row, row.translation_text ?? '', after);
	}

	for (const [unitId, after] of Object.entries(elongated)) {
		if (targetIds.has(unitId)) continue;
		const row = db.prepare(`
			SELECT unit_id, source_type, category, source_file, line_no, field_path,
			       speaker, original_text, translation_text
			FROM translation_units WHERE unit_id = ?
		`).get(unitId);
		if (!row) {
			report.missing.push({ unit_id: unitId, kind: 'elongated-missing', before: '', after });
			report.totals.missing += 1;
			continue;
		}
		report.totals.elongatedExtras += 1;
		addChange('elongated-extra', row, row.translation_text ?? '', after);
	}

	if (apply && (report.totals.missing > 0 || report.totals.bad > 0)) {
		throw new Error(`refusing to apply: ${report.totals.missing} missing, ${report.totals.bad} bad`);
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
console.log(`targets: ${report.totals.targets} (auto ${report.totals.auto}, overrides ${report.totals.overridden}, elongated ${report.totals.elongatedTargets})`);
console.log(`companions: ${report.totals.companions}; elongated extras: ${report.totals.elongatedExtras}`);
console.log(`missing: ${report.totals.missing}; bad: ${report.totals.bad}; unchanged: ${report.totals.skippedSame}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
