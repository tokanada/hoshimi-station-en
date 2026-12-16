import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';

function projectRoot() {
	if (process.env.PROJECT_ROOT) return path.resolve(process.env.PROJECT_ROOT);
	const cwd = process.cwd();
	if (existsSync(path.resolve(cwd, 'data', 'hoshimi.sqlite3'))) return cwd;
	return path.resolve(cwd, '..');
}

const dbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.resolve(projectRoot(), 'data', 'hoshimi.sqlite3');

let db;

function hasColumn(database, table, column) {
	return database.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function migrate(database) {
	if (!hasColumn(database, 'translation_units', 'revision')) {
		database.exec('ALTER TABLE translation_units ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
	}
	database.exec(`
		CREATE TABLE IF NOT EXISTS ai_reviews (
			unit_id TEXT PRIMARY KEY,
			base_revision INTEGER NOT NULL,
			base_original_text TEXT NOT NULL,
			base_translation_text TEXT NOT NULL,
			verdict TEXT NOT NULL CHECK(verdict IN ('ok', 'suggested')),
			notes TEXT NOT NULL DEFAULT '',
			reviewed_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS ai_suggestions (
			unit_id TEXT PRIMARY KEY,
			translation_text TEXT NOT NULL,
			reason TEXT NOT NULL,
			reference_unit_ids TEXT NOT NULL DEFAULT '[]',
			base_revision INTEGER NOT NULL,
			base_original_text TEXT NOT NULL,
			base_translation_text TEXT NOT NULL,
			created_at TEXT NOT NULL,
			accepted_at TEXT,
			accepted_by TEXT
		);
		INSERT OR IGNORE INTO ai_reviews
			(unit_id, base_revision, base_original_text, base_translation_text, verdict, notes, reviewed_at)
		SELECT s.unit_id, s.base_revision, s.base_original_text, s.base_translation_text, 'suggested', s.reason, s.created_at
		FROM ai_suggestions s JOIN translation_units u ON u.unit_id = s.unit_id
		WHERE s.accepted_at IS NULL AND s.base_revision = u.revision
		  AND s.base_original_text = u.original_text AND s.base_translation_text = u.translation_text;
		CREATE TRIGGER IF NOT EXISTS track_unit_revision
		AFTER UPDATE OF original_text, translation_text ON translation_units
		WHEN NEW.original_text IS NOT OLD.original_text OR NEW.translation_text IS NOT OLD.translation_text
		BEGIN
			UPDATE translation_units SET revision = OLD.revision + 1 WHERE unit_id = NEW.unit_id;
		END;
		CREATE TABLE IF NOT EXISTS users (
			nickname TEXT PRIMARY KEY,
			pin TEXT NOT NULL,
			created_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS ai_daily_usage (
			nickname TEXT NOT NULL,
			usage_date TEXT NOT NULL,
			request_count INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			PRIMARY KEY(nickname, usage_date)
		);
		CREATE TABLE IF NOT EXISTS new_import_units (
			unit_id TEXT NOT NULL,
			original_text TEXT NOT NULL,
			imported_at TEXT NOT NULL,
			PRIMARY KEY(unit_id, original_text)
		);
		CREATE INDEX IF NOT EXISTS idx_new_import_units_time ON new_import_units(imported_at);
		CREATE TABLE IF NOT EXISTS translation_changes (
			id INTEGER PRIMARY KEY,
			unit_id TEXT NOT NULL,
			original_text TEXT NOT NULL,
			previous_text TEXT NOT NULL,
			previous_translator_name TEXT NOT NULL DEFAULT '',
			translation_text TEXT NOT NULL,
			translator_name TEXT NOT NULL,
			changed_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_translation_changes_unit ON translation_changes(unit_id, id DESC);
		CREATE INDEX IF NOT EXISTS idx_translation_changes_recent ON translation_changes(datetime(changed_at) DESC, id DESC)
	`);
	if (!hasColumn(database, 'translation_units', 'translator_name')) {
		database.exec("ALTER TABLE translation_units ADD COLUMN translator_name TEXT NOT NULL DEFAULT ''");
	}
	database.exec(`CREATE INDEX IF NOT EXISTS idx_units_recent
		ON translation_units(datetime(updated_at) DESC, unit_id DESC)
		WHERE translation_text <> '' AND translator_name <> ''`);
	if (!hasColumn(database, 'translation_changes', 'previous_translator_name')) {
		database.exec("ALTER TABLE translation_changes ADD COLUMN previous_translator_name TEXT NOT NULL DEFAULT ''");
	}
	database.exec(`
		DROP TRIGGER IF EXISTS track_translation_changes;
		CREATE TRIGGER track_translation_changes
		AFTER UPDATE OF translation_text ON translation_units
		WHEN trim(OLD.translation_text) <> '' AND NEW.translation_text <> OLD.translation_text
		BEGIN
			INSERT INTO translation_changes
				(unit_id, original_text, previous_text, previous_translator_name, translation_text, translator_name, changed_at)
			VALUES
				(NEW.unit_id, NEW.original_text, OLD.translation_text, OLD.translator_name, NEW.translation_text,
				 NEW.translator_name, datetime('now'));
		END
	`);
	// Additive tables for agent batch saves: agent_batches is one batch, agent_batch_lines
	// holds the previous unit values each saved line must be restored from on undo.
	database.exec(`
		CREATE TABLE IF NOT EXISTS agent_batches (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			batch_id TEXT NOT NULL UNIQUE,
			agent TEXT NOT NULL,
			overwrite_human INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			undone_at TEXT
		);
		CREATE TABLE IF NOT EXISTS agent_batch_lines (
			batch_id TEXT NOT NULL,
			unit_id TEXT NOT NULL,
			original_text TEXT NOT NULL,
			previous_text TEXT NOT NULL,
			previous_status TEXT NOT NULL,
			previous_translator_name TEXT NOT NULL,
			translation_text TEXT NOT NULL,
			translator_name TEXT NOT NULL,
			saved_at TEXT NOT NULL,
			previous_updated_at TEXT,
			undone_at TEXT,
			PRIMARY KEY (batch_id, unit_id)
		);
		CREATE INDEX IF NOT EXISTS idx_agent_batch_lines_unit ON agent_batch_lines(unit_id);
	`);
}

export function getDb() {
	if (!db) {
		db = new DatabaseSync(dbPath);
		db.exec('PRAGMA query_only = OFF');
		db.exec('PRAGMA busy_timeout = 5000');
		// Bound disk use: cap the WAL file left behind after checkpoints.
		db.exec('PRAGMA journal_size_limit = 67108864');
		db.exec('PRAGMA wal_autocheckpoint = 1000');
		migrate(db);
	}
	return db;
}

export function all(sql, params = {}) {
	return getDb().prepare(sql).all(params);
}

export function get(sql, params = {}) {
	return getDb().prepare(sql).get(params);
}

export function run(sql, params = {}) {
	return getDb().prepare(sql).run(params);
}

export function json(data, init = {}) {
	return new Response(JSON.stringify(data), {
		...init,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			...(init.headers ?? {})
		}
	});
}
