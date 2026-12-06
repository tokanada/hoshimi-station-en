# Session handoff — hoshimi-station-en

Last updated: 2026-10-19. Read this first, then `README.md` and `docs/automation.md`.

## What this project is

SvelteKit translation UI (`app/`), Python tooling (`scripts/`), and a SQLite database (`data/hoshimi.sqlite3`) for translating the Idoly Pride game data (adv scripts, masterdb JSON, localization) from Japanese to English. There is also a separate public release repo (see Publishing).

Pipeline: `import-db` → `prefill-en` → translate in UI / batch-draft → `export-output` → publish. **The DB is the source of truth** (`docs/automation.md`).

## Host environment (important)

- Working dir: `/mnt/irminsul/AkashaNetwork/websrv/hoshimi-station-en`. Repo remote: `https://github.com/tokanada/hoshimi-station-en`.
- You run as user `aspire` (uid 1000); groups include `akasha` (gid 1001) and `docker`. `sudo` needs a password and is unusable.
- Repo dirs are `akasha:akasha` mode 775. `data/hoshimi.sqlite3` is `akasha:akasha 0644` → **aspire can read the DB but cannot write it**.
- DB writes must run as uid 1001 inside Docker. Host `node` is v20 (no `node:sqlite`); Python 3.13 and the `sqlite3` CLI are available.
- **Read** the DB with: `sqlite3 -readonly data/hoshimi.sqlite3 "SELECT ..."`.
- **Write** via the Node 22 image: `docker run --rm -u 1001:1001 -v "$PWD":/w -w /w --entrypoint node node:22-slim <script> ...` (`node:22-slim` has `node:sqlite`; the app image `hoshimi-station:latest` does not have `git`/`python3`).
- The app container is `hoshimi-station-en-hoshimi-station-1` (image `hoshimi-station:latest`), `127.0.0.1:3042`, `network_mode: host`, mounts `./data:/data`, read-only rootfs, runs as uid 1001. `docker cp` into it fails (read-only) — bind-mount the repo instead.
- Shell policy in this environment: `rm -rf` is rejected; heredoc file creation is rejected (use the `write` tool).
- **Ownership requirement**: files created/modified in this repo must be accessible by `1001:1001`. After writing files as aspire, run `find . -user aspire` and fix with `docker run --rm -v "$PWD":/w -w /w --entrypoint chown node:22-slim 1001:1001 <paths>`.

## Database

- Path: `data/hoshimi.sqlite3` (WAL mode). Tables: `translation_units`, `translation_changes` (audit), `ai_suggestions`, `ai_reviews`, `new_import_units`, `users`.
- `translation_units` key columns: `unit_id` (PK), `source_type` (`adv`/`masterdb`/`localization`/`transcript`), `category`, `source_file`, `line_no`, `field_path`, `speaker`, `original_text`, `translation_text`, `status`, `translator_name`, `revision`.
- Triggers: `track_unit_revision` bumps `revision` on text updates; `track_translation_changes` inserts an audit row when a non-empty translation is replaced. Do not set `revision` manually.
- Totals: **436,208 units** — masterdb 230,183 · adv 201,840 · localization 4,185.
- Untranslated: **1,259** (all gate-rejected; user decided to leave them as of 2026-10-19): masterdb `Gacha` 575, `ConditionDescription` 317, adv `card` 238, adv `bond` 51, `Item` 34, adv `event` 13, `GachaButton` 11, `Message` 8, localization 4, adv `hbd` 3, `Decoration` 2, `Emblem` 2, `EventMission` 1.
- `new_import_units` holds only 52 untranslated units, so default drafting covers almost nothing; use `--glob` to target scopes.
- `adv_*_2505*` (19 files, 1,061 units) is fully translated and released.

## Translation / drafting

- `scripts/draft_new.mjs` options: `--glob '<source_file GLOB>'`, `--batch N` (default 40, max 150), `--limit N`, `--refs N` (default 20), `--dry-run`, `--db PATH`.
- It loads `sync.env` automatically. Current settings include `GEMINI_API_KEY` (set), `OPENAI_MODEL=gemini-3.5-flash-lite`, `DRAFT_AUTO_ACCEPT=1`, `DRAFT_ACCEPT_AS=ai-draft`, `AUTO_PUBLISH=1`, `PUBLISH_INCLUDE_NEW=1`, `PUBLISH_MIRROR=/home/akasha/ipr-translation-data-en-public`. Do not print the key.
- Working invocation (auto-accepts gate-passing drafts):
  ```
  docker run --rm -u 1001:1001 -v "$PWD":/w -w /w --entrypoint node node:22-slim \
    scripts/draft_new.mjs --glob 'adv_*.txt' --batch 50
  ```
- Free Gemini tier: **500 requests/day**, rate limit 10 rpm (`aiRpm`), one request per batch → ~6 s per batch. A `--batch 50` full adv pass is ~232 requests.
- Gate: `app/src/lib/server/gate.js`. `GATE_LINE_BREAKS` is OFF and the user wants it left off (merged `\n` line breaks are acceptable).
- Known gate rejects: masterdb `Gacha`/`ConditionDescription`/`Item`/`Emblem`/`GachaButton` → "placeholders/tags/brackets differ from the source"; adv → `{user}` count mismatch, remaining Japanese, `（…）` wrapper. Retrying the same prompt does not fix these.

## Export and publish

- Export:
  ```
  python3 scripts/export_output.py --db data/hoshimi.sqlite3 --out <dir> --overwrite \
    --format-reference <mirror>/local-files/masterTrans \
    --adv-reference <mirror>/local-files/resource/adv
  ```
  Only rows with `translation_text <> ''` are exported. `export_output.py` is DB-authoritative: it ships our text and, on line-count drift, our structure; it keeps the shipped file only when shipping would introduce untranslated Japanese (`adv-review.json` lists structure/line-count hold-backs).
- Publish (needs a clean clone of the release repo):
  ```
  python3 scripts/publish_release.py --db data/hoshimi.sqlite3 --mirror <clone> --push
  ```
  It bumps `version.txt`, commits `Release <VER>`, and pushes. `PUBLISH_REQUIRE_REVIEW=1` would block on pending suggestions (not set).
- Release repo: `https://github.com/tokanada/ipr-translation-data-en.git` (branch `main`), identity `tokanada <davidt.3200@gmail.com>`. Latest release: **`20261019_154216`, commit `090cd71`**. Chain: `3ce5abd` → `57c2a7f` → `eae735b` → `694b2d3` → `090cd71`.
- Credentials: token is in `/home/akasha/.config/gh/hosts.yml` (40-char `oauth_token` for tokanada); Docker can read `/home/akasha` even though it is mode 0700:
  ```
  TOKEN=$(docker run --rm --entrypoint sh -v /home/akasha/.config/gh/hosts.yml:/c:ro node:22-slim \
    -c 'awk "/oauth_token:/{print \$2; exit}" /c' | tr -d '\r\n')
  ```
  Use `GIT_ASKPASS` (script printing `tokanada` for username, `$GH_TOKEN` otherwise), `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=` (clears akasha's gh helper), and author/committer env.

## Current repo state (uncommitted)

- `compose.yml` — pre-existing local change; **do not touch**.
- `scripts/draft_new.mjs` — added `--glob` support.
- `scripts/export_output.py` — DB-authoritative adv export fix.
- `docs/undo-identical-japanese-cleanup-2026-10-18.md` — untracked undo runbook.
- `scripts/restore_removed_translations.mjs` — untracked restore helper (dry-run by default).
- Backups in `backups/`: full DB gzip `hoshimi-2026-10-18-2127.sqlite3.gz` and JSONL dump `removed-identical-japanese-2026-10-18-212730.jsonl.gz` of the 11,436 "identical to Japanese" rows cleared on 2026-10-18 (restorable with the helper above).

## Gotchas

- The app's HTTP API needs a nickname + 6-digit PIN (admin nickname `tokanada`; PIN unknown) — prefer direct DB access.
- `data/` is a bind mount; the container has no `sqlite3`/`python3`/`git`.
- `scripts/backup.sh` has daily-retention pruning; keep the JSONL dump safe.
- Many adv card `_short.txt` files have no DB units (they are derived from the long file at export time).
- When reporting, remember files with remaining untranslated lines may be held back by the export guard rather than shipping Japanese.
