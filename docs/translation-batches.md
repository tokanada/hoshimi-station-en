# Agent translation batches

A token-authenticated way for an AI agent to save real translations directly (instead of only leaving
suggestions for a human to accept) and to undo a saved batch by id. It is exposed as two MCP tools and two
HTTP endpoints. The core logic lives in `app/src/lib/server/translation-batches.js`.

## What a batch save does

`saveBatch(...)` validates the whole request first, then checks each line independently against the current
database row, inside one SQLite transaction. A rejected line does not abort the rest of the batch.

- **Limit:** 1–100 lines per batch and at most 400 KiB (409,600 bytes) for the whole serialized request
  (`{agent, translations, overwrite_human}`). `agent` is 1–16 characters from letters, digits, space, `.`, `_`, `-`
  (no leading/trailing space). The stored translator name is `[agent] <name>` in `translation_units` and
  `agent_batch_lines`.
- **Per-line checks, in order:**
  1. unit does not exist → `not_found`
  2. `base_original_text` does not match the unit's current `original_text` → `stale`
  3. line breaks are normalised to the source's layout; if the text is blank → `empty`
  4. if the normalised text is longer than 20,000 characters → `too_long`
  5. identical to the current `translation_text` → `unchanged` (not counted as saved)
  6. the current text is non-blank and was written by a human (not `[agent] …` / `[BOT] …` / `ai-draft`) and
     `overwrite_human` is not `true` → `human_edited`
  7. `base_revision` does not match the unit's current revision → `stale`
  8. the unit already has non-blank text and `base_translation_text` is missing or does not equal that text →
     `stale` (compare-and-swap, so you cannot overwrite text you have not read)
  9. the server quality gate rejects the line (same `gate.js` checks as manual edits) → `gate_failed` with
     `gateMessage`
- **Filling a blank line** needs no `base_translation_text`; **replacing existing non-blank text** always
  requires it matching the current text, including when `overwrite_human: true` is used to replace a
  human-edited line.
- **Saving** sets `translation_units.translation_text`, `status='translated'`, `translator_name` to the
  agent credit and `updated_at=datetime('now')`. The existing `track_unit_revision` / `track_translation_changes`
  triggers bump `revision` and record the edit history just like a manual edit. `previous_*` values are stored
  on the batch line for undo.
- **Batch id:** a batch row (`agent_batches`, random UUID `batch_id`) is created only when at least one line is
  saved. All-unchanged or all-rejected requests return `batch_id: null` and write nothing.
- **Suggestions:** batches never insert, accept or reject rows in `ai_suggestions`. Each saved line reports
  `pending_suggestion: true` if an unaccepted suggestion exists for that unit, so the agent knows a stale
  suggestion still sits in the UI review queue.

### Request body

```json
{
  "agent": "codex",
  "overwrite_human": false,
  "translations": [
    {
      "unit_id": "…",
      "translation_text": "Translated text",
      "base_revision": 3,
      "base_original_text": "Source text",
      "base_translation_text": "Text currently shown (required only when replacing non-blank text)"
    }
  ]
}
```

`base_translation_text` is optional; omit it (or send empty) for a unit whose displayed translation is blank.

### Response

```json
{
  "ok": true,
  "batch_id": "uuid-or-null",
  "agent": "[agent] codex",
  "counts": { "saved": 1, "unchanged": 1, "rejected": 1 },
  "saved": [
    { "unit_id": "…", "translation_text": "…", "revision": 4, "warnings": [], "pending_suggestion": false }
  ],
  "unchanged": [{ "unit_id": "…" }],
  "rejected": [{ "unit_id": "…", "code": "human_edited", "reason": "…" }]
}
```

Malformed requests (non-object body, bad `agent`, missing/empty/too-many `translations`, bad field types,
a raw `translation_text` field longer than 20,000 characters, or a serialized request over 400 KiB) fail the
whole call with HTTP `400` before any write. An oversized request gets a clear JSON error telling the caller
to split the batch into smaller calls (rather than the adapter's bare `413`). A per-line rejection carries
`unit_id`, `code` from the list above, and `reason`; a repeated `unit_id` within the same batch rejects that
later line with code `duplicate` without aborting the rest.

## Undo

`undoBatch(batchId)` restores each line of the batch to its stored previous text, status, translator name and
`updated_at`. It is deliberately conservative and never overwrites newer work:

- A line is skipped with `already_undone` if it was already restored (or undone previously).
- It is skipped with `not_found` if the unit no longer exists.
- It is skipped with `changed_since` if the unit's `translation_text`, `translator_name`, `original_text` or
  `updated_at` no longer match what the batch saved, or if a newer agent batch has since saved that unit.
  Revision is **not** compared: nightly ingest rebuilds the table and resets `revision` to 0, and undo must
  still work after that.
- Restored lines are reported in `restored: [{unit_id, translation_text}]`; skipped lines in
  `skipped: [{unit_id, code, reason}]`. The response is `{ok: true, batch_id, counts: {restored, skipped},
  restored, skipped}`. Unknown batch → `404`; missing/empty/non-string `batch_id` → `400`.
- A batch's `undone_at` is set when at least one line is restored; individual lines carry `undone_at` too.
  A line skipped with `changed_since` is not marked undone, so retrying the undo later restores it if the
  unit has meanwhile returned to the exact state this batch saved (for example after the newer batch that
  owned it was itself undone).

## HTTP API

Both endpoints use the existing bearer token authentication (`Authorization: Bearer $CODEX_API_TOKEN`,
`requireCodexToken`) and, when configured, the Cloudflare Access service-token headers.

| Method | Path | Body | Success |
| --- | --- | --- | --- |
| POST | `/api/translation-batches` | save request above | `200` with the save result |
| POST | `/api/translation-batches/undo` | `{ "batch_id": "…" }` | `200` with the undo result |

Errors are JSON `{error: "…"}`: `400` malformed JSON/body/invalid input (including a request over the
400 KiB cap and a raw `translation_text` field over 20,000 characters), `404` unknown batch on undo, `401`
bad/missing bearer token, `503` `CODEX_API_TOKEN` not configured on the server. Responses are marked
`Cache-Control: no-store`.

## MCP tools

| Tool | Input | Annotations |
| --- | --- | --- |
| `save_translation_batch` | `{agent, translations, overwrite_human?}` (same shapes; 1–100 lines, ≤400 KiB serialized) | write, destructive |
| `undo_translation_batch` | `{batch_id}` | write, destructive, idempotent |

The MCP server forwards the arguments to the HTTP endpoints and returns the JSON result as text and
`structuredContent`; non-2xx responses become `isError: true` tool results with `{error, status}`. Before
sending, the MCP server checks the serialized argument size and rejects anything over 400 KiB locally with
an `isError` result telling the agent to split the call (nothing is sent); the server keeps the same 400 KiB
cap for direct HTTP callers. Zod schemas on the MCP side validate the basic shape; per-line validation and
quality gates stay on the server.

The existing `CODEX_API_TOKEN` gains direct translation-write and batch-undo power with this feature (it
could previously read, submit suggestions and mark reviews). Anyone holding the token can replace
non-human text with a matching base text and replace human-edited text when they explicitly set
`overwrite_human: true` and the current `base_translation_text`; protect and rotate it like a write
credential. Humans editing in the UI are still protected from silent overwrites because the default is to
reject `human_edited` lines.

## Gemini batch translation

The token-authenticated Gemini batch runner translates untranslated units with the station's own configured
AI provider (`app/src/lib/server/ai-client.js`; the provider and model come from the station environment, for
example `GEMINI_API_KEY` for Gemini or `OPENAI_*` / `HYPER_*` for an OpenAI-compatible endpoint). The core logic
lives in `app/src/lib/server/gemini-batches.js`; it is exposed as two MCP tools and two HTTP endpoints.

- **Selection:** only units whose `translation_text` is blank after trimming and that have no
  `ai_suggestions` row at all (accepted or not). Provide either `unit_ids` (1–100 unique non-empty strings) or
  `filters` (an object with at least one key from `source_type`, `category`, `speaker`, `scope_type`, `scope_id`,
  `source_file`, each value a non-empty string) — never both and never neither. Unknown top-level keys, unknown
  filter keys, an empty `filters` object, `limit` without `filters`, and invalid `limit`/`dry_run` types are
  rejected with `400` by the library (not only the route). `limit` is a whole number 1–100 (default `40`) and is
  only valid with `filters`. For `unit_ids`, requested ids that are not selected are returned in `excluded` as
  `{unit_id, code}` with code `not_found`, `already_translated` or `has_suggestion`.
- **Dry run:** `dry_run: true` never needs a provider key, never consumes allowance, works while another job is
  running, and never returns a `job_id`. It returns `units` as `{unit_id, source_file, speaker, original_text}`
  plus `excluded`.
- **Real run order:** validate, select (return `ok: true` with `selected: 0` and no `job_id` when nothing
  matches), check the configured provider key (`503`), check the one-at-a-time lock (`409`, response includes
  the running `job_id`), consume one daily allowance slot (`429`), then create the job. A refused start does not
  consume allowance.
- **Daily cap:** `GEMINI_BATCH_DAILY_LIMIT` must be a whole positive number; otherwise the default is `20`.
  Usage is counted in `ai_daily_usage` under nickname `[agent] gemini` using the existing JST day rule.
- **Prompt payload:** each row uses the same fields as `/api/ai-translate` (`unit_id`, `category`, `field_path`,
  `speaker`, `original_text`, `translation_text`, `needs_translation`). Up to 200 nearest translated lines from
  the targets' source files are sent as reference rows. If earlier failures exist, a target row also carries
  `previous_attempt` with the earlier problem and rejected text, and the prompt asks for a corrected translation.
- **Saving:** `saveBatch` is called with agent name `gemini` (credit `[agent] gemini`) and never sends
  `overwrite_human`. Every selected unit's `revision` and `original_text` are read at selection, before the
  provider call, and passed as `base_revision` / `base_original_text`; a stale snapshot or a human edit made
  during the provider call is rejected and kept. Saved lines are undoable with `undo_translation_batch`.
  Rejected lines come back with the reason and the rejected text (`rejected_text`).
- **Statuses:** `processing`, `complete` or `failed`. Provider failure, unparseable output, zero usable
  translations and any exception produce `failed`. Polling returns `job_id`, `status`, `created_at`,
  `finished_at`, `selected` and `excluded`; a `complete` job also returns the configured `model`, `batch_id`,
  `counts`, `saved`, `unchanged` and `rejected` lists from `saveBatch`, `omitted` (unit ids the model did not
  return) and `warnings`. `rejected` entries carry `unit_id`, `code`, `reason` and `rejected_text`. Warnings
  carry `unit_id`, `message` and `code`; missing-placeholder warnings also carry `rejected_text`. A failed job carries a fixed error message. A failed job may also
  carry `model`, `warnings` and `omitted` when the response parsed but no usable translation remained.
- **Retries:** no automatic retry happens. Rerunning the same `unit_ids` within 24 hours passes each earlier
  problem to Gemini, unless the station restarted.
- **Errors and secrets:** error text returned to clients is fixed, project-written text (at most an HTTP status
  number); raw exception messages, provider response bodies, URLs, headers, prompts and API keys are never
  returned or written to logs.
- **Provider deadline:** waiting for the provider call has a fixed 30-minute overall deadline. If it passes, the
  job becomes `failed` with the fixed error `The AI provider did not answer within 30 minutes.` and the
  one-at-a-time lock is released, so a later start is accepted. A response or rejection that arrives after the
  deadline is discarded: it never saves lines or changes the failed job, and a late rejection is not an unhandled
  rejection. The deadline timer is cleared when the call settles in time and does not keep the process alive.
- **Expiry and restarts:** finished jobs expire 24 hours after finishing; a `processing` job is never pruned and
  reading a job never deletes it. The one-at-a-time lock is released on every outcome. A server restart loses
  the status of a running job but not lines it has already saved. The model is whatever the station
  configuration selects.

For `POST /api/gemini-batches`: a real start returns `202` with `{status: "processing", job_id, selected, …}`,
and a dry run or a zero-unit selection returns `200` without a `job_id`. `GET /api/gemini-batches?job_id=…`
returns the job status above. Unknown jobs return `404`; bad bodies/options return `400`; other status errors
use `409`/`429`/`503`; unexpected route errors return a generic `500` message. Responses are `no-store`.

## Publishing and `PUBLISH_REQUIRE_REVIEW=1`

Saved lines are ordinary non-blank `translation_units` rows, so `export_output.py` / `publish_release.py`
export them in the next publish (the nightly `auto_sync.sh` with `AUTO_PUBLISH=1` runs publish even when
upstream is unchanged). They carry `status='translated'` and translator `[agent] <name>`; no human approval
step is added for batch lines. `PUBLISH_REQUIRE_REVIEW=1` only counts unaccepted rows in `ai_suggestions`;
batch saves never create those, so they do not add blockers, but any existing pending AI suggestion
(including a stale one for a unit later filled by a batch, or one from `draft_new.mjs` on another unit)
still blocks the whole release with rc 3 until accepted or rejected. Batch tools do not change that setting.

## Migration and rollback

The schema change is additive and idempotent: `migrate()` in `app/src/lib/server/db.js` adds
`agent_batches`, `agent_batch_lines` and `idx_agent_batch_lines_unit` with `IF NOT EXISTS`. No existing
tables, rows, triggers or env vars change. Take a database backup before deploying (see
`docs/deployment.md` §7); the migration runs automatically on the first database open.

Rollback: undo batches you want reversed first, then deploy the previous commit; the older app ignores the
new tables and keeps working with all translation rows (including batch-saved ones), and the
`translation_changes` table retains the normal edit history for every batch save. A restored pre-deploy
backup is a full database snapshot: it reverts all changes made after that backup, including batch saves,
UI edits and suggestions, not just the migration. Dropping `agent_batch_lines` / `agent_batches` is optional
cleanup and loses the undo history. Rolling back only the client `mcp/` directory hides the tools from the
agent while the server endpoints stay available to token holders. Full steps are in `docs/deployment.md` §7.

## Tests

`app/tests/translation-batches.test.js` (25 tests) covers the library: every rejection code
(`not_found`, `stale` for source/revision/base text, `empty`, `too_long`, `unchanged`, `human_edited`,
`gate_failed`, `duplicate`), line-break normalisation, the 400 KiB request cap, 1–100 line bounds, quality
gate warnings and `pending_suggestion`, human/machine/draft protection and explicit overwrite with a
matching base, transaction rollback on failure, save/undo and stale-undo cases (including ingest reset to
revision 0), batch list ordering and migration. `app/tests/translation-batches-api.test.js` covers HTTP auth,
status codes, error shapes, no-store headers and the request byte cap; `app/tests/reserved-nicknames.test.js`
covers reserved agent/system nicknames at `/api/user` and login. `app/tests/gemini-batches.test.js` covers the
Gemini batch runner and route with an in-memory database (selection, excluded codes, validation, dry run,
allowance, lock, failure, the 30-minute provider deadline with late responses and rejections, revision snapshot,
human-edit protection, undo, job expiry and error redaction);
`app/tests/ai-output.test.js` covers the shared AI output parser. The MCP tools are covered in `mcp/tests/`
(tool forwarding, non-2xx isError results, strict filters and the local size guard). Run:

```bash
node --test app/tests/*.test.js
npm --prefix mcp test
npm run build
```
