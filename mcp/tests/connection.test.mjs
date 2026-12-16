import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('real stdio MCP handshake, tools, API forwarding, validation and conflict reporting', async (t) => {
  const requests = [];
  const site = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, cfId: req.headers['cf-access-client-id'], cfSecret: req.headers['cf-access-client-secret'], body: raw ? JSON.parse(raw) : undefined });
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer test-secret') { res.statusCode = 401; res.end(JSON.stringify({ error: 'unauthorized' })); return; }
    if (url.pathname === '/api/ai-suggestions') { res.statusCode = 409; res.end(JSON.stringify({ error: 'The item has changed.' })); return; }
    if (url.pathname === '/api/translation-batches') {
      const forwarded = raw ? JSON.parse(raw) : undefined;
      if (forwarded?.translations?.[0]?.unit_id === 'unit-too-big') { res.statusCode = 400; res.end(JSON.stringify({ error: 'the request is too large: the server limit is 409600 bytes. Split the batch into smaller calls.' })); return; }
      res.end(JSON.stringify({ ok: true, batch_id: 'batch-1', agent: 'agent-1', counts: { saved: 1, unchanged: 0, rejected: 1 },
        saved: [{ outcome: 'saved', unit_id: 'unit-1', translation_text: 'English', revision: 8, warnings: [], pending_suggestion: false }],
        unchanged: [], rejected: [{ outcome: 'rejected', unit_id: 'unit-2', code: 'empty', reason: 'translation_text must not be blank.' }] }));
      return;
    }
    if (url.pathname === '/api/translation-batches/undo') { res.end(JSON.stringify({ ok: true, batch_id: 'batch-1', counts: { restored: 1, skipped: 1 }, restored: [{ outcome: 'restored', unit_id: 'unit-1' }], skipped: [{ outcome: 'skipped', unit_id: 'unit-2', reason: 'changed since the batch was saved.' }] })); return; }
    if (url.pathname === '/api/gemini-batches') {
      if (req.method === 'POST') {
        const forwarded = raw ? JSON.parse(raw) : undefined;
        if (forwarded?.dry_run) {
          res.end(JSON.stringify({ ok: true, status: 'complete', dry_run: true, selected: 2, units: [{ unit_id: 'u1', source_file: 'story.txt', speaker: 'speaker', original_text: '原文' }, { unit_id: 'u2', source_file: 'story.txt', speaker: 'speaker', original_text: '原文' }], excluded: [] }));
        } else {
          res.statusCode = 202;
          res.end(JSON.stringify({ ok: true, status: 'processing', job_id: 'gemini-real-1', selected: 3, excluded: [] }));
        }
      } else {
        res.end(JSON.stringify({ job_id: 'gemini-real-1', status: 'complete', created_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', selected: 3, excluded: [], model: 'gemini-2.5-flash', batch_id: 'batch-gemini-1', counts: { saved: 3, unchanged: 0, rejected: 0 }, saved: [], unchanged: [], rejected: [], omitted: [], warnings: [] }));
      }
      return;
    }
    res.end(JSON.stringify(url.pathname.endsWith('guidelines') ? { markdown: 'guidelines' } : { units: [{ unit_id: '日本語', revision: 7 }], next_cursor: null }));
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../server.mjs', import.meta.url))],
    env: { ...env, HOSHIMI_SITE_URL: `http://127.0.0.1:${site.address().port}`, CODEX_API_TOKEN: 'test-secret', CF_ACCESS_CLIENT_ID: 'cf-id.access', CF_ACCESS_CLIENT_SECRET: 'cf-secret' }
  });
  const client = new Client({ name: 'hoshimi-test', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 12);
  assert.ok(tools.some((tool) => tool.name === 'save_translation_batch'));
  assert.ok(tools.some((tool) => tool.name === 'undo_translation_batch'));
  assert.ok(tools.some((tool) => tool.name === 'start_gemini_translation'));
  assert.ok(tools.some((tool) => tool.name === 'get_gemini_translation'));
  const startTool = tools.find((tool) => tool.name === 'start_gemini_translation');
  const getTool = tools.find((tool) => tool.name === 'get_gemini_translation');
  const saveTool = tools.find((tool) => tool.name === 'save_translation_batch');
  const suggestTool = tools.find((tool) => tool.name === 'submit_ai_suggestion');
  assert.match(startTool.description, /normal way to translate/i);
  assert.match(startTool.description, /configured Gemini key/i);
  assert.match(startTool.description, /without review/i);
  assert.match(startTool.description, /dry_run/i);
  assert.match(startTool.description, /undo_translation_batch/i);
  assert.match(startTool.description, /batch_id/i);
  assert.match(getTool.description, /processing/);
  assert.match(getTool.description, /complete/);
  assert.match(getTool.description, /failed/);
  for (const tool of [saveTool, suggestTool]) {
    assert.match(tool.description, /supplied by the user or another tool/i);
    assert.match(tool.description, /must not compose translations itself unless the user explicitly asks/i);
  }
  assert.ok(!tools.some((tool) => /accept|sql|delete/.test(tool.name)));
  assert.ok(client.getInstructions().includes('Never auto-accept'));
  assert.ok(client.getInstructions().includes('start_gemini_translation'));
  assert.match(client.getInstructions(), /dry_run/);
  assert.match(client.getInstructions(), /configured Gemini key/);
  assert.match(client.getInstructions(), /must not compose translations itself unless the user explicitly asks/i);
  await client.callTool({ name: 'get_review_progress', arguments: { source_file: 'story.txt' } });
  assert.equal(requests.at(-1).path, '/api/codex/progress');
  await client.callTool({ name: 'mark_translation_reviewed', arguments: { unit_id: 'reviewed', base_revision: 3, base_original_text: '原文', base_translation_text: 'translation', notes: 'no edit needed' } });
  assert.equal(requests.at(-1).path, '/api/codex/review');
  assert.equal(requests.at(-1).body.notes, 'no edit needed');
  await client.callTool({ name: 'translation_guidelines', arguments: {} });
  const result = await client.callTool({ name: 'search_translations', arguments: { q: '日本語', match: 'exact', limit: 2 } });
  assert.equal(result.structuredContent.units[0].unit_id, '日本語');
  assert.deepEqual(requests.at(-1).query, { q: '日本語', match: 'exact', limit: '2' });
  const count = requests.length;
  const invalid = await client.callTool({ name: 'get_translation_context', arguments: { unit_id: '日本語', radius: 999 } });
  assert.equal(invalid.isError, true);
  assert.equal(requests.length, count);
  const body = { unit_id: '日本語', translation_text: 'English', reason: 'context', base_revision: 7, base_original_text: '日本語', base_translation_text: '', reference_unit_ids: ['ref'] };
  const conflict = await client.callTool({ name: 'submit_ai_suggestion', arguments: body });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.status, 409);
  assert.deepEqual(requests.at(-1).body, body);
  assert.deepEqual([requests.at(-1).cfId, requests.at(-1).cfSecret], ['cf-id.access', 'cf-secret']);
  assert.ok(!JSON.stringify(conflict).includes('test-secret'));
  assert.ok(!JSON.stringify(conflict).includes('cf-secret'));
  const batchBody = { agent: 'agent-1', translations: [
    { unit_id: 'unit-1', translation_text: 'English', base_revision: 7, base_original_text: '日本語' },
    { unit_id: 'unit-2', translation_text: '', base_revision: 3, base_original_text: '原文', base_translation_text: 'old' }
  ], overwrite_human: true };
  const batchResult = await client.callTool({ name: 'save_translation_batch', arguments: batchBody });
  assert.equal(batchResult.isError, undefined);
  assert.equal(requests.at(-1).path, '/api/translation-batches');
  assert.equal(requests.at(-1).auth, 'Bearer test-secret');
  assert.deepEqual(requests.at(-1).body, batchBody);
  assert.deepEqual([requests.at(-1).cfId, requests.at(-1).cfSecret], ['cf-id.access', 'cf-secret']);
  assert.equal(batchResult.structuredContent.batch_id, 'batch-1');
  assert.equal(batchResult.structuredContent.counts.saved, 1);
  assert.equal(batchResult.structuredContent.saved[0].outcome, 'saved');
  assert.equal(batchResult.structuredContent.rejected[0].code, 'empty');
  const undoResult = await client.callTool({ name: 'undo_translation_batch', arguments: { batch_id: 'batch-1' } });
  assert.equal(requests.at(-1).path, '/api/translation-batches/undo');
  assert.deepEqual(requests.at(-1).body, { batch_id: 'batch-1' });
  assert.equal(undoResult.structuredContent.counts.restored, 1);
  assert.equal(undoResult.structuredContent.restored[0].outcome, 'restored');
  const serverError = await client.callTool({ name: 'save_translation_batch', arguments: { agent: 'agent-1', translations: [{ unit_id: 'unit-too-big', translation_text: 'x', base_revision: 1, base_original_text: '原文' }] } });
  assert.equal(serverError.isError, true);
  assert.equal(serverError.structuredContent.status, 400);
  assert.match(serverError.structuredContent.error, /too large/);
  assert.match(serverError.structuredContent.error, /Split the batch/);
  const beforeInvalid = requests.length;
  const emptyBatch = await client.callTool({ name: 'save_translation_batch', arguments: { agent: 'agent-1', translations: [] } });
  assert.equal(emptyBatch.isError, true);
  const oversizedBatch = await client.callTool({ name: 'save_translation_batch', arguments: { agent: 'agent-1', translations: Array.from({ length: 101 }, (_, i) => ({ unit_id: `u${i}`, translation_text: 'x', base_revision: 1, base_original_text: '原文' })) } });
  assert.equal(oversizedBatch.isError, true);
  const hugeBatch = await client.callTool({ name: 'save_translation_batch', arguments: { agent: 'agent-1', translations: Array.from({ length: 30 }, (_, i) => ({ unit_id: `huge-${i}`, translation_text: 'x'.repeat(20000), base_revision: 1, base_original_text: '原文' })) } });
  assert.equal(hugeBatch.isError, true);
  assert.match(hugeBatch.content[0].text, /400 KiB/);
  assert.match(hugeBatch.content[0].text, /Split/);
  assert.equal(requests.length, beforeInvalid, 'oversized or invalid calls must not reach the site');

  // Gemini batch translation tools
  const geminiDryRun = await client.callTool({ name: 'start_gemini_translation', arguments: { unit_ids: ['u1', 'u2'], dry_run: true } });
  assert.equal(geminiDryRun.isError, undefined);
  assert.equal(requests.at(-1).path, '/api/gemini-batches');
  assert.equal(requests.at(-1).body.dry_run, true);
  assert.equal(geminiDryRun.structuredContent.status, 'complete');
  assert.equal(geminiDryRun.structuredContent.selected, 2);
  assert.equal(geminiDryRun.structuredContent.units[0].unit_id, 'u1');

  const beforeStrict = requests.length;
  const badFilter = await client.callTool({ name: 'start_gemini_translation', arguments: { filters: { nonsense: 'x' } } });
  assert.equal(badFilter.isError, true);
  const emptyFilter = await client.callTool({ name: 'start_gemini_translation', arguments: { filters: {} } });
  assert.equal(emptyFilter.isError, true);
  assert.equal(requests.length, beforeStrict, 'strict filter validation must reject before calling the site');

  const geminiReal = await client.callTool({ name: 'start_gemini_translation', arguments: { filters: { category: 'dialogue' }, limit: 3 } });
  assert.equal(geminiReal.isError, undefined);
  assert.equal(requests.at(-1).path, '/api/gemini-batches');
  assert.equal(geminiReal.structuredContent.status, 'processing');
  assert.equal(geminiReal.structuredContent.job_id, 'gemini-real-1');

  const geminiStatus = await client.callTool({ name: 'get_gemini_translation', arguments: { job_id: 'gemini-real-1' } });
  assert.equal(geminiStatus.isError, undefined);
  assert.equal(requests.at(-1).path, '/api/gemini-batches');
  assert.equal(requests.at(-1).query.job_id, 'gemini-real-1');
  assert.equal(geminiStatus.structuredContent.status, 'complete');
  assert.equal(geminiStatus.structuredContent.batch_id, 'batch-gemini-1');
});
