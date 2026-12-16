import { json } from '$lib/server/db.js';
import { requireCodexToken } from '$lib/server/codex-auth.js';
import { startGeminiBatch, getGeminiBatch } from '$lib/server/gemini-batches.js';

const NO_STORE = { 'cache-control': 'no-store' };

export async function POST(event) {
	const auth = requireCodexToken(event);
	if (auth) return auth;

	let body;
	try {
		body = await event.request.json();
	} catch {
		return json({ error: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE });
	}

	const { unit_ids, filters, limit, dry_run } = body || {};

	// Validate inputs
	if (unit_ids !== undefined && !Array.isArray(unit_ids)) {
		return json({ error: 'unit_ids must be an array.' }, { status: 400, headers: NO_STORE });
	}
	if (filters !== undefined && (typeof filters !== 'object' || filters === null || Array.isArray(filters))) {
		return json({ error: 'filters must be an object.' }, { status: 400, headers: NO_STORE });
	}
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
		return json({ error: 'limit must be an integer between 1 and 100.' }, { status: 400, headers: NO_STORE });
	}
	if (dry_run !== undefined && typeof dry_run !== 'boolean') {
		return json({ error: 'dry_run must be a boolean.' }, { status: 400, headers: NO_STORE });
	}

	try {
		const result = await startGeminiBatch({ unit_ids, filters, limit, dry_run });
		const status = result.dry_run || result.status === 'complete' ? 200 : 202;
		return json(result, { status, headers: NO_STORE });
	} catch (err) {
		const status = err.status || 500;
		return json({ error: err.message }, { status, headers: NO_STORE });
	}
}

export async function GET(event) {
	const auth = requireCodexToken(event);
	if (auth) return auth;

	const url = new URL(event.request.url);
	const jobId = url.searchParams.get('job_id');

	if (!jobId) {
		return json({ error: 'job_id query parameter is required.' }, { status: 400, headers: NO_STORE });
	}

	try {
		const result = getGeminiBatch(jobId);
		return json(result, { headers: NO_STORE });
	} catch (err) {
		const status = err.status || 500;
		return json({ error: err.message }, { status, headers: NO_STORE });
	}
}