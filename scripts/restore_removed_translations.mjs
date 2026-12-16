#!/usr/bin/env node
/**
 * Restore rows cleared by the "identical to Japanese" cleanup.
 *
 * The dump is a gzipped JSONL file written before the cleanup; each line is the
 * full translation_units row as it existed at that moment.
 *
 * Usage:
 *   node scripts/restore_removed_translations.mjs <dump.jsonl.gz> [--db PATH] [--apply] [--force]
 *
 *   --db PATH   database (default: $DB_PATH or data/hoshimi.sqlite3)
 *   --apply     actually write; without it the script only reports
 *   --force     also overwrite units that have been edited since the cleanup
 *
 * By default a row is restored only when its translation_text is still empty,
 * so translations written after the cleanup are never clobbered. Rows whose
 * text is already back to the dumped value are reported as "already restored".
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(2);
}

const argv = process.argv.slice(2);
const dumpPath = argv.shift();
if (!dumpPath || dumpPath.startsWith('--')) {
	console.error('Usage: node scripts/restore_removed_translations.mjs <dump.jsonl.gz> [--db PATH] [--apply] [--force]');
	process.exit(2);
}

let dbPath = process.env.DB_PATH || 'data/hoshimi.sqlite3';
let apply = false;
let force = false;
for (let i = 0; i < argv.length; i += 1) {
	if (argv[i] === '--db') {
		dbPath = argv[++i];
		if (!dbPath) fail('--db needs a path');
	} else if (argv[i] === '--apply') {
		apply = true;
	} else if (argv[i] === '--force') {
		force = true;
	} else {
		fail(`unknown argument: ${argv[i]}`);
	}
}

const rows = gunzipSync(readFileSync(dumpPath))
	.toString('utf8')
	.split('\n')
	.filter((line) => line.trim())
	.map((line) => JSON.parse(line));

const db = new DatabaseSync(dbPath, { readOnly: !apply });
db.exec('PRAGMA busy_timeout=60000');

const select = db.prepare('SELECT translation_text, status FROM translation_units WHERE unit_id = ?');
const update = db.prepare(`
	UPDATE translation_units
	SET translation_text = ?, status = ?, translator_name = ?, updated_at = ?
	WHERE unit_id = ?
`);

let restore = 0;
let already = 0;
let skippedEdited = 0;
let missing = 0;

if (apply) db.exec('BEGIN IMMEDIATE');
try {
	for (const row of rows) {
		const current = select.get(row.unit_id);
		if (!current) {
			missing += 1;
			continue;
		}
		if (current.translation_text === row.translation_text && current.status === row.status) {
			already += 1;
			continue;
		}
		if (current.translation_text !== '' && !force) {
			skippedEdited += 1;
			continue;
		}
		restore += 1;
		if (apply) {
			update.run(row.translation_text, row.status, row.translator_name, row.updated_at, row.unit_id);
		}
	}
	if (apply) db.exec('COMMIT');
} catch (error) {
	if (apply) {
		try { db.exec('ROLLBACK'); } catch {}
	}
	throw error;
}

console.log(`${apply ? 'restored' : 'would restore'}: ${restore}`);
console.log(`already restored: ${already}`);
console.log(`skipped (edited since cleanup): ${skippedEdited}`);
console.log(`missing units: ${missing}`);
console.log(`total in dump: ${rows.length}`);
if (!apply) console.log('dry run only; add --apply to write');
db.close();
