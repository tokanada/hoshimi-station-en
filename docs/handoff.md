# Handoff (short)

Project: `hoshimi-station-en` — SQLite translation pipeline. **The DB is the source of truth.**
Full details: `docs/session-handoff.md`.

- You are `aspire`; the DB belongs to uid 1001.
  Read: `sqlite3 -readonly data/hoshimi.sqlite3 "..."`
  Write: `docker run --rm -u 1001:1001 -v "$PWD":/w -w /w --entrypoint node node:22-slim <script>` (host node 20 lacks `node:sqlite`).
- State: 436,208 units; **1,259 untranslated** (all gate-rejected — leave them). Last release `090cd71` / `20261019_154216`.
- Draft: `scripts/draft_new.mjs --glob '<GLOB>' --batch 50` (auto-accept via `sync.env`; Gemini free tier 500 req/day, 10 rpm; keep `GATE_LINE_BREAKS` off).
- Export: `scripts/export_output.py --db data/hoshimi.sqlite3 --out <dir> --overwrite --format-reference <mirror>/local-files/masterTrans --adv-reference <mirror>/local-files/resource/adv`
- Publish: `scripts/publish_release.py --db data/hoshimi.sqlite3 --mirror <clean clone> --push`
- Rules: don't touch `compose.yml`; no `rm -rf`/heredocs; chown new repo files to `1001:1001`; don't print the API key.
