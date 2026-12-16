# Phone call transcripts: progress note (updated 2026-12-05)

Goal: AI translation pass over the 549 voiced phone-call transcripts → load them into the DB → humans
can review and edit them in the GUI.

## Done
1. **Proofreading** (see git history / older notes): 549 calls, 5,629 lines, in
   `transcripts/phone/*.json` with stable per-segment `line` numbers. `transcripts/` is not tracked in git:
   it must exist on the host that runs the DB rebuild or ingest, so back it up separately.
   43 lines are flagged `check_audio` with a `proofread_note`.
2. **Translation script** `scripts/translate_transcripts.py` (stdlib Python, OpenAI-compatible Gemini
   endpoint, key `GEMINI_API_KEY` from `.env`). One request per call, ~10k tokens each; system prompt =
   ai-guidelines + GLOSSARY + a PHONE CALL TASK section. Validates the line mapping and that no Japanese
   remains; resumable; writes `transcripts/phone_en/<clip>.json`; failures go to `_failures.jsonl`;
   exits 2 on a daily-quota 429. Usage:
   `python3 scripts/translate_transcripts.py --model gemini-4-hydrogen [--only id,id] [--force] [--dry-run]`
3. **Import**: `import_transcripts()` in `scripts/import_db.py`, called inside `rebuild()` before
   `restore_existing_translations()`, so rebuilds no longer lose transcript rows or edits.
   Units: `transcript:Telephone:<tel>:line:NNN`, source_type `transcript`, category `Telephone`,
   scope `telephone/<tel>`, `context_json` = timings, confidence, flags, proofread_note, text_raw.
   AI text goes in as status `prefilled`, translator `[ai] <model>`.
   Incremental tool for the live DB: `python3 scripts/import_transcripts.py [--dry-run]` (only fills
   empty translations; never overwrites human work). `manage.py` rebuild now backs up the DB first and
   warns/offers restore if unit_ids vanish.
   Tested on a DB copy: 5,629 inserted, rerun inserts 0, no translation_changes rows created.
4. **UI** (app/src): telephone pages get a "Call Transcript" section; progress badges count transcript
   lines; bulk-fill skips transcripts; unit title "speaker · Line N · m:ss–m:ss"; "check audio" /
   "low confidence" badges; collapsible "Whisper original"; AI context spans the whole call.
   Verified by a Docker build + API checks against the DB copy (no screenshot: no Playwright on host).

5. **Live (2026-12-06):** all 549 calls translated (5,629 lines, 5.7M tokens, 0 failures), committed
   (ea376f9); backup `backups/hoshimi-pre-transcripts-20261206_003006.sqlite3`; imported into the live DB
   as uid 1001 via a python:3.12-slim container (all 5,629 prefilled); app container rebuilt.
   Live DB must only be opened as uid 1001 (the app's user): files created by uid 1000 broke app writes.

## Next steps
1. Humans review/edit the prefilled lines in the GUI; check the 43 `check_audio` lines against the audio.
2. Release: `scripts/export_phone_subtitles.py` (run by `publish_release.py`, skip with `--no-phone`) adds
   calls missing from the shipped `phoneSubtitles.json` (145 on 2026-12-06) and replaces an existing human
   subtitle only when every DB line of that call is human translated/reviewed; the 509 shipped calls are
   otherwise kept byte-identical (verify() aborts the release otherwise).

## Files here
- `raw/`, `transcripts_clean/`, `proofread_proposals.json`, `scripts/` — proofreading-stage working files.
