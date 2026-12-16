# Undo: identical-to-Japanese translation cleanup (2026-10-18)

On **2026-10-18 21:27** (server time) a batch cleanup ran against `data/hoshimi.sqlite3`.

## What was changed

Rows where the translation was an exact copy of the Japanese original were cleared:

- `translation_text` set to `''`
- `status` set to `'new'`
- `translator_name` set to `''`
- `updated_at` set to the time of the cleanup
- `revision` incremented by the `track_unit_revision` trigger
- the old text and translator were recorded automatically in `translation_changes`
  by the `track_translation_changes` trigger

Criteria: `translation_text = original_text` and the original contains Japanese
characters (kana, kanji, `々`, half-width katakana). **11,436 rows** were cleared
(11,434 `adv`, 2 `localization`), including 945 rows in the `adv_*_2505*` files.
Rows whose original was already English or language-neutral punctuation were left
untouched (966 identical rows remain, e.g. `POP O-next`, `？？？`, `～～♪`).

## Artifacts

| File | SHA-256 | Contents |
|---|---|---|
| `backups/removed-identical-japanese-2026-10-18-212730.jsonl.gz` | `3ae193824ee8e24517f8b774ea4123574b8bf9296a2fd6a4b602fd5426630485` | One JSON object per cleared row, with every original field (text, status, translator, revision, timestamps) |
| `backups/hoshimi-2026-10-18-2127.sqlite3.gz` | `551ceebf7db31499b55249026f94ce0cf58c0d7041762b792b313b3cfd66365b` | Full pre-change database (online `.backup`, integrity checked) |

Check them with:

```bash
sha256sum backups/removed-identical-japanese-2026-10-18-212730.jsonl.gz \
          backups/hoshimi-2026-10-18-2127.sqlite3.gz
```

> The daily backup job keeps only the newest files (`scripts/backup.sh`, retention
> in days). Copy the full DB backup somewhere else if you want it for longer than
> the retention window. The JSONL dump is not touched by retention.

A third copy of every removed value lives in the `translation_changes` table
(11,436 rows inserted during the cleanup).

## Option A — restore from the JSONL dump (recommended)

`scripts/restore_removed_translations.mjs` restores rows from the dump.
It is **dry-run by default** and only restores units whose `translation_text`
is still empty, so translations written after the cleanup are never overwritten.

The host `node` is v20 and lacks `node:sqlite`; run the script with the app's
Node 22 image instead (this mounts the repo and runs as the data owner):

```bash
# Dry run: report what would be restored
docker run --rm -u 1001:1001 -v "$PWD":/w -w /w --entrypoint node \
  hoshimi-station:latest \
  scripts/restore_removed_translations.mjs \
  backups/removed-identical-japanese-2026-10-18-212730.jsonl.gz \
  --db data/hoshimi.sqlite3

# Apply
docker run --rm -u 1001:1001 -v "$PWD":/w -w /w --entrypoint node \
  hoshimi-station:latest \
  scripts/restore_removed_translations.mjs \
  backups/removed-identical-japanese-2026-10-18-212730.jsonl.gz \
  --db data/hoshimi.sqlite3 --apply
```

Expected dry-run result right after the cleanup: `would restore: 11436`,
`skipped (edited since cleanup): 0`.

Options:

- `--db PATH` — database to use (default `data/hoshimi.sqlite3`).
- `--apply` — write; without it nothing changes.
- `--force` — also overwrite units that have been re-translated since the cleanup.
  Avoid this unless you deliberately want to discard newer work.

To restore a subset, filter the JSONL first:

```bash
zcat backups/removed-identical-japanese-2026-10-18-212730.jsonl.gz \
  | grep 'adv_love_2505' \
  | gzip > /tmp/removed-2505.jsonl.gz
```

then pass `/tmp/removed-2505.jsonl.gz` to the script above.

## Option B — restore one unit from the audit table

The old value is in `translation_changes`:

```sql
SELECT id, changed_at, previous_text, previous_translator_name
FROM translation_changes
WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text'
ORDER BY id DESC
LIMIT 5;
```

Then put it back (only if the unit is still empty):

```sql
UPDATE translation_units
SET translation_text = (
        SELECT previous_text FROM translation_changes
        WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text'
        ORDER BY id DESC LIMIT 1
    ),
    status = (
        SELECT CASE
                   WHEN previous_translator_name LIKE '[import]%' THEN 'prefilled'
                   WHEN previous_translator_name <> '' THEN 'translated'
                   ELSE 'new'
               END
        FROM translation_changes
        WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text'
        ORDER BY id DESC LIMIT 1
    ),
    translator_name = (
        SELECT previous_translator_name FROM translation_changes
        WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text'
        ORDER BY id DESC LIMIT 1
    ),
    updated_at = datetime('now')
WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text'
  AND translation_text = '';
```

## Option C — full database rollback

This restores the exact state at 21:27 and **discards every edit made after that**,
including anything translated since. Prefer Option A unless the database is broken.

Run as the user that owns `data/` (uid 1001):

```bash
docker compose stop
cp data/hoshimi.sqlite3 /tmp/hoshimi-before-rollback.sqlite3   # keep the current DB too
gunzip -c backups/hoshimi-2026-10-18-2127.sqlite3.gz > data/hoshimi.sqlite3
rm -f data/hoshimi.sqlite3-wal data/hoshimi.sqlite3-shm
chown 1001:1001 data/hoshimi.sqlite3
docker compose start
```

Removing `-wal` and `-shm` is required: a leftover WAL from the current database
must not be applied to the restored file.

## Verify after restoring

```bash
# 0 right after the cleanup; 11,436 after a full restore, or the
# number restored after a partial one.
sqlite3 -readonly data/hoshimi.sqlite3 \
  "SELECT count(*) FROM translation_units
   WHERE translation_text = original_text
     AND original_text GLOB '*[ぁ-んァ-ヶ一-龯]*';"

# Spot-check a restored unit
sqlite3 -readonly -header -column data/hoshimi.sqlite3 \
  "SELECT unit_id, status, translator_name, substr(translation_text,1,40)
   FROM translation_units
   WHERE unit_id = 'adv:adv_love_2505_04_03.txt:2:text';"

# Integrity
sqlite3 -readonly data/hoshimi.sqlite3 "PRAGMA integrity_check;"
```
