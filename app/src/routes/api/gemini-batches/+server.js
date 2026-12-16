import { json } from '$lib/server/db.js';
import { requireCodexToken } from '$lib/server/codex-auth.js';
import { startGeminiBatch, getGeminiBatch } from '$lib/server/gemini-batches.js';

export async function POST(event) {
	const auth = requireCodexToken(event);
	if (auth) return auth;

	let body;
	try {
		body = await event.request.json();
	} catch {
		return json({ error: 'Invalid JSON body.' }, { status: 400 });
	}

	const { unit_ids, filters, limit, dry_run } = body || {};

	// Validate inputs
	if (unit_ids !== undefined && !Array.isArray(unit_ids)) {
		return json({ error: 'unit_ids must be an array.' }, { status: 400 });
	}
	if (filters !== undefined && (typeof filters !== 'object' || filters === null || Array.isArray(filters))) {
		return json({ error: 'filters must be an object.' }, { status: 400 });
	}
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
		return json({ error: 'limit must be an integer between 1 and 100.' }, { status: 400 });
	}
	if (dry_run !== undefined && typeof dry_run !== 'boolean') {
		return json({ error: 'dry_run must be a boolean.' }, { status: 400 });
	}

	try {
		const result = await startGeminiBatch({ unit_ids, filters, limit, dry_run });
		const status = result.dry_run || result.status === 'complete' ? 200 : 202;
		return json(result, { status });
	} catch (err) {
		const status = err.status || 500;
		return json({ error: err.message }, { status });
	}
}

export async function GET(event) {
	const auth = requireCodexToken(event);
	if (auth) return auth;

	const url = new URL(event.request.url);
	const jobId = url.searchParams.get('job_id');

	if (!jobId) {
		return json({ error: 'job_id query parameter is required.' }, { status: 400 });
	}

	try {
		const result = getGeminiBatch(jobId);
		return json(result);
	} catch (err) {
		const status = err.status || 500;
		return json({ error: err.message }, { status });
	}
}