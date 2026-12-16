#!/usr/bin/env node
/**
 * One-row correction for the "eldest sister" case.
 *
 * The general Onee-san/Onii-san pass initially reduced
 *   "The eldest sister idol of Hoshimi!"
 * to
 *   "The onee-san idol of Hoshimi!"
 * dropping the useful "eldest" modifier. The source is
 * `星見最古参たるお姉さんアイドルを！`; keep "eldest" and romanize only the
 * sibling term:
 *   "The eldest onee-san idol of Hoshimi!"
 *
 * Usage:
 *   node --experimental-sqlite scripts/fix_onee_san_eldest.mjs [--db PATH] [--report PATH] [--apply]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const UNIT_ID = 'masterdb:Message:message-instant-hrk-00026:details[6;messageDetailId].text';
const EXPECTED = 'The onee-san idol of Hoshimi!';
const DESIRED = 'The eldest onee-san idol of Hoshimi!';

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
	reportPath = `backups/onee-onii-san-eldest-correction-${stamp}.json`;
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

const db = new DatabaseSync(dbPath, { readOnly: !apply });
db.exec('PRAGMA busy_timeout=60000');

const selectRow = db.prepare(`
	SELECT unit_id, original_text, translation_text
	FROM translation_units
	WHERE unit_id = ?
`);
const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, updated_at = datetime('now')
	WHERE unit_id = ?
`);

const report = {
	db: dbPath,
	unit_id: UNIT_ID,
	expected_before: EXPECTED,
	desired_after: DESIRED,
	apply,
	generated_at: new Date().toISOString(),
	status: '',
	before: '',
	after: '',
	original_text: '',
};

const row = selectRow.get(UNIT_ID);
if (!row) fail(`row not found: ${UNIT_ID}`);

report.before = row.translation_text ?? '';
report.after = report.before;
report.original_text = row.original_text ?? '';

if (!/お姉さん/.test(report.original_text)) {
	fail(`source does not contain お姉さん: ${UNIT_ID}`);
}

try {
	if (report.before === DESIRED) {
		report.status = 'already-correct';
	} else if (report.before !== EXPECTED) {
		fail(`unexpected current text for ${UNIT_ID}: ${JSON.stringify(report.before)}`);
	} else {
		report.status = apply ? 'corrected' : 'would-correct';
		report.after = DESIRED;
		if (apply) {
			db.exec('BEGIN IMMEDIATE');
			update.run(DESIRED, UNIT_ID);
			const stored = selectRow.get(UNIT_ID)?.translation_text ?? '';
			if (stored !== DESIRED) {
				throw new Error(`verification failed: stored text differs for ${UNIT_ID}`);
			}
			db.exec('COMMIT');
		}
	}
} catch (error) {
	if (apply) {
		try { db.exec('ROLLBACK'); } catch {}
	}
	report.status = 'error';
	report.error = String(error);
	mkdirSync(dirname(reportPath), { recursive: true });
	writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
	throw error;
}

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

console.log(`${report.status}: ${UNIT_ID}`);
console.log(`before: ${report.before}`);
console.log(`after : ${report.after}`);
console.log(`report: ${reportPath}`);
if (!apply) console.log('dry run only; rerun with --apply to write');

db.close();
