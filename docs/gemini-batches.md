# Gemini batch translation

A token-authenticated way to start a background Gemini translation batch: the server selects untranslated
units, sends them to the Gemini API (`gemini-2.5-flash`), parses and validates the response, and saves the
results as an agent batch. It is exposed as two MCP tools and two HTTP endpoints. The core logic lives in
`app/src/lib/server/gemini-batches.js`.

## What a batch does

1. **Select units** — by explicit `unit_ids` or corpus `filters` (source_type, category, speaker,
   scope_type, scope_id, source_file). Only untranslated units (empty `translation_text`) are selected,
   capped at 100 per batch. An optional `limit` further restricts the count.
2. **Dry run** — when `dry_run: true`, the job returns immediately with the selected `unit_ids` and count
   without calling Gemini or consuming daily quota.
3. **Daily cap** — each non-dry-run job consumes one slot from `ai_daily_usage` (nickname `gemini:<job_id>`).
   The default limit is 5 per day; set `GEMINI_BATCH_DAILY_LIMIT` to override. Exceeding the cap returns
   `429`.
4. **Concurrency guard** — only one Gemini job may be running at a time. Starting a second while one is
   running returns `409`.
5. **Gemini call** — the server builds a translation prompt (system + user), calls
   `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`, and
   reads the response text.
6. **Parse & validate** — the response is parsed via `ai-output.js` (handles markdown fences, finds the
   JSON array). Each item is checked for source echoes, empty text, missing placeholders, and line-break
   normalisation. If ≥ 50% of items (minimum 3) are source echoes, the job is marked failed.
7. **Save** — valid translations are saved in a single SQLite transaction via the same `translation_units`
   update and `agent_batches` / `agent_batch_lines` tables used by `save_translation_batch`. The agent
   credit is `[agent] gemini`. Saved lines are undoable with `undo_translation_batch`.

### Request body (POST `/api/gemini-batches`)

```json
{
  "unit_ids": ["u1", "u2"],
  "filters": { "category": "dialogue" },
  "limit": 50,
  "dry_run": false
}
```

Provide either `unit_ids` or `filters` (or neither, to select all untranslated). `limit` is optional
(1–100). `dry_run` defaults to `false`.

### Response

- **Dry run or no units:** `{ job_id, status: "complete", dry_run: true, selected, unit_ids }` (200)
- **Accepted:** `{ job_id, status: "accepted", selected }` (202) — poll with GET
- **Error:** `{ error: "…" }` with status 400/404/409/429/502/503

### Polling (GET `/api/gemini-batches?job_id=…`)

```json
{
  "job_id": "…",
  "status": "complete",
  "created_at": "2025-01-01T00:00:00.000Z",
  "dry_run": false,
  "selected": 10,
  "result": {
    "batch_id": "uuid-or-null",
    "saved": 8,
    "rejected": 2,
    "warnings": 1,
    "source_echoes": 0
  },
  "error": null
}
```

Status values: `accepted`, `running`, `complete`, `failed`. On failure, `error` contains the message
(without API keys).

## Configuration

| Env var | Purpose | Default |
| --- | --- | --- |
| `GEMINI_API_KEY` | API key for Gemini (required) | — |
| `GEMINI_BATCH_DAILY_LIMIT` | Max non-dry-run jobs per day | 5 |

`GEMINI_API_KEY` must be set in the server environment. The key is never returned in error messages or
job results.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `start_gemini_translation` | Start a batch (dry run or real); returns `job_id` |
| `get_gemini_translation` | Poll a job's status and result |

Both tools forward to the HTTP API with the same `CODEX_API_TOKEN` authentication.

## Shared output parsing

The parsing logic (`parseTranslationArray`, `processTranslationItems`, etc.) lives in
`app/src/lib/server/ai-output.js` and is shared with the existing `ai-translate` flow. Functions:

- `parseTranslationArray(text)` — strip fences, find JSON array
- `isSourceEcho(item, originalTexts)` — detect identical source/translation
- `hasMissingPlaceholders(original, translation)` — check for lost `{name}`, `%s` etc.
- `normalizeLineBreaks(translation, source)` — match source line endings
- `processTranslationItems(parsed, byId)` — full validation pipeline, returns
  `{ translations, warnings, sourceEchoCount }`

## Tests

- `app/tests/ai-output.test.js` — parsing, echo detection, placeholder checks, line-break normalisation
- `app/tests/gemini-batches.test.js` — unit selection, dry run, daily cap, concurrency, error handling,
  API key leak prevention
- `mcp/tests/connection.test.mjs` — MCP tool forwarding and response shape

```bash
node --test app/tests/*.test.js
npm --prefix mcp test
npm run build
```