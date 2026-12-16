import { json } from '$lib/server/db.js';
import { requireCodexToken } from '$lib/server/codex-auth.js';
import { undoBatch } from '$lib/server/translation-batches.js';

export async function POST({ request }) {
	const denied = requireCodexToken(request);
	if (denied) return denied;
	let body;
	try { body = await request.json(); } catch { return json({ error: 'A JSON body is required.' }, { status: 400 }); }
	if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'A JSON object body is required.' }, { status: 400 });
	try { return json(undoBatch(body.batch_id), { headers: { 'cache-control': 'no-store' } }); }
	catch (error) { if (error.status) return json({ error: error.message }, { status: error.status }); throw error; }
}