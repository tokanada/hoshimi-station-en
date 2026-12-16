# Codex MCP / token API

A token-authenticated HTTP API plus a local STDIO MCP server (`mcp/server.mjs`) let an AI agent read translation units, submit suggestions, mark units reviewed, save batches of translations directly, and start background Gemini translation batches. Suggestions appear in the site's "AI suggestions" panel, and a human clicks "Use" to apply them. Batch saves are written straight to the translation table through the same quality gates as manual edits and can be undone by batch id; see `docs/translation-batches.md`. Gemini batches automate the translation of untranslated units through the station's configured AI provider; see the Gemini batch translation section in `docs/translation-batches.md`.

**Scope of `CODEX_API_TOKEN`:** the token is not read-only. Before batch tools existed it could already submit suggestions and mark units reviewed; it can now also save translations directly (including replacing a human-edited line when the request explicitly sets `overwrite_human: true` and supplies the line's current text as `base_translation_text`) and undo a saved batch. Treat it as a translation-write credential and keep it out of logs, prompts and git.

## Connecting

1. Set `CODEX_API_TOKEN` in the site's server environment.
2. `npm install --prefix mcp` (Node >= 22.13).
3. Copy `mcp/env.example` to `mcp/.env` and set `HOSHIMI_SITE_URL` and `CODEX_API_TOKEN`. If the site is behind Cloudflare Access, also set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (a Service Token allowed by a Service Auth policy); they are sent as `CF-Access-Client-Id`/`CF-Access-Client-Secret` headers alongside the bearer token. Set both or neither.
4. Add the server to your Codex config using `mcp/codex-config.example.toml` (server name `hoshimi_station`, command `node mcp/server.mjs`).

## Tools

| Tool | Purpose |
| --- | --- |
| `translation_guidelines` | Return the translation guidelines |
| `list_translation_units` | List units with filters and cursor paging |
| `search_translations` | Search source/translation text (`match`: contains or exact) |
| `get_translation_unit` | Read one unit with its current revision |
| `get_translation_context` | Read neighboring units (radius 0-20, default 5) |
| `submit_ai_suggestion` | Submit a suggested translation with a reason |
| `mark_translation_reviewed` | Mark a unit reviewed with notes |
| `get_review_progress` | total, reviewed, unchanged, suggested, pending, changed, unreviewed, percent |
| `save_translation_batch` | Save 1–100 translations in one batch (≤400 KiB serialized); per-line quality-gate results and human-edit protection |
| `undo_translation_batch` | Restore the previous text of a saved batch's lines that have not changed since |
| `start_gemini_translation` | Normal way to translate: the station's configured Gemini key translates and saves directly to the live station without review; use `dry_run` first to preview; returns `job_id` |
| `get_gemini_translation` | Poll a Gemini batch job's status (`processing`, `complete`, `failed`) and result |

Write `reason` and `notes` in English.

## Saving translations in batches

`save_translation_batch` takes `{agent, translations: [{unit_id, translation_text, base_revision, base_original_text, base_translation_text?}], overwrite_human?}`. `agent` is a short name (letters, digits, space, `.`, `_`, `-`; stored as `[agent] <name>`). A batch holds 1–100 lines and its serialized arguments must be at most 400 KiB (409,600 bytes): the MCP server rejects a larger call locally before sending and tells you to split it; a direct HTTP request over the cap gets a clear `400` JSON error saying to split the batch (not a bare `413`). Each line is checked independently: missing unit, stale base, empty text, `too_long` (over 20,000 characters after line-break normalisation), quality-gate failure and human-edited protection are reported per line without aborting the rest of the batch; a repeated `unit_id` later in the same call is rejected as `duplicate`. A line that fills a blank translation needs no base text. A line that replaces existing non-blank text must pass the same text as `base_translation_text` (compare-and-swap); a human-edited line is additionally refused unless `overwrite_human: true` is set explicitly. Lines identical to the current text are reported unchanged and no batch is recorded. The result carries `batch_id` (keep it to undo), `counts`, `saved`, `unchanged` and `rejected`. Batches never create, accept or reject rows in `ai_suggestions`. Non-2xx server responses are returned as `isError: true` with `{error, status}` (including the clear oversized-request `400`). Full response shape and undo semantics are in `docs/translation-batches.md`.

Saved lines are ordinary `translation_units` rows, so the next nightly export/publish includes them, with the `PUBLISH_REQUIRE_REVIEW=1` caveat described in `docs/automation.md`.

## Starting a Gemini translation batch

`start_gemini_translation` selects untranslated units with no AI suggestion (`unit_ids` or strict `filters`,
never both), sends them through the station's configured AI provider, and saves the results directly to the
live station without review as an agent batch under agent `gemini`. The station's own configured key and model
do the translating. The calling agent never writes translations itself. Up to 200 nearest translated lines are
sent as references. Rejected lines come back with the reason and the rejected text. A failed job may carry
warnings and omitted. Rerunning the same `unit_ids` within 24 hours passes each earlier problem to Gemini,
unless the station restarted. There is no automatic retry. Use `dry_run: true` to preview the selected units
without calling the provider, needing a key or using allowance; a dry run never returns a `job_id`. A real start
returns a `job_id` for polling with `get_gemini_translation` (`processing`, `complete` or `failed`). Keep the
returned `batch_id` and pass it to `undo_translation_batch` to revert the saved lines. The daily cap defaults to
20 jobs; set `GEMINI_BATCH_DAILY_LIMIT` to a whole positive number to override. Only one job may run at a time
(a second start gets `409` with the running `job_id`). Finished jobs expire 24 hours after finishing. A server
restart loses a running job's status but not lines already saved. Full details are in
`docs/translation-batches.md`.

## Resuming a review (`review=pending`)

Always re-read the first page of `review=pending`; never reuse an old cursor. Completion is tied to the unit's revision, original text, and translation, so any change makes the unit pending again.

## Example prompts

- "Fetch the guidelines, then review the pending units for this card. Submit suggestions only for clear errors, with an English reason."
- "Check progress, then continue with `review=pending`."

## HTTP API

| Method | Path |
| --- | --- |
| GET | `/api/codex/units` |
| GET | `/api/codex/unit` |
| GET | `/api/codex/context` (radius 0-20, default 5) |
| GET | `/api/codex/guidelines` |
| GET | `/api/codex/progress` |
| POST | `/api/ai-suggestions` (see `docs/ai-suggestions.md`) |
| POST | `/api/codex/review` — `{unit_id, base_revision, base_original_text, base_translation_text, notes}` |
| POST | `/api/translation-batches` — save a batch, body and response in `docs/translation-batches.md` |
| POST | `/api/translation-batches/undo` — `{batch_id}`; restore a batch's unchanged lines |
| POST | `/api/gemini-batches` — start a Gemini translation batch, body and response in `docs/translation-batches.md` |
| GET | `/api/gemini-batches?job_id=…` — poll a Gemini batch job's status (`processing`, `complete` or `failed`) |

All endpoints require `Authorization: Bearer $CODEX_API_TOKEN` (and the Cloudflare Access service-token headers when the site is behind Access). The batch endpoints return `400` for malformed bodies or invalid input (including requests over 400 KiB serialized or a raw `translation_text` field over 20,000 characters), `404` for an unknown `batch_id` on undo, `401` for a bad token and `503` when `CODEX_API_TOKEN` is unset. Behind Cloudflare Access, make sure the Service Auth policy also covers `/api/ai-suggestions`, `/api/translation-batches/*` and `/api/gemini-batches` if it is scoped by path.

Filters: `status` (all|translated|untranslated), `review` (all|pending|reviewed|changed|unreviewed), `suggestion` (all|missing|fresh|stale), `q` with `match` (contains|exact), `source_type`, `category`, `speaker`, `scope_type`, `scope_id`, `source_file`, `limit` 1-200 (default 50), `cursor`.

A `409` means the unit changed since you read it: re-read it and retry. Review records are stored in the `ai_reviews` table. Batch lines live in `agent_batches` / `agent_batch_lines`.

## Verification

```bash
node --test app/tests/codex-api.test.js app/tests/codex-review-persistence.test.js app/tests/ai-suggestions.test.js app/tests/translation-batches.test.js app/tests/translation-batches-api.test.js app/tests/recent-translations.test.js app/tests/ai-output.test.js app/tests/gemini-batches.test.js
npm --prefix mcp test
npm run build
```
