import { json } from '$lib/server/db.js';
import { requireCodexToken } from '$lib/server/codex-auth.js';
import { startGeminiBatch, getGeminiBatch } from '$lib/server/gemini-batches.js';

const NO_STORE = { 'cache-control': 'no-store' };

function errorResponse(error) {
	if (error && error.status) {
		const body = { error: error.message };
		if (error.job_id) body.job_id = error.job_id;
		return json(body, { status: error.status, headers: NO_STORE });
	}
	return json({ error: 'Internal server error.' }, { status: 500, headers: NO_STORE });
}

export async function POST({ request }) {
	const denied = requireCodexToken(request);
	if (denied) return denied;

	let body;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'A JSON body is required.' }, { status: 400, headers: NO_STORE });
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'A JSON object body is required.' }, { status: 400, headers: NO_STORE });
	}

	try {
		const result = await startGeminiBatch(body);
		const status = result.status === 'processing' ? 202 : 200;
		return json(result, { status, headers: NO_STORE });
	} catch (error) {
		if (error && !error.status) {
			console.error('[gemini-batches] unexpected request error');
			return json({ error: 'Internal server error.' }, { status: 500, headers: NO_STORE });
		}
		return errorResponse(error);
	}
}

export function GET({ request }) {
	const denied = requireCodexToken(request);
	if (denied) return denied;

	const url = new URL(request.url);
	const jobId = url.searchParams.get('job_id');
	if (!jobId) {
		return json({ error: 'job_id query parameter is required.' }, { status: 400, headers: NO_STORE });
	}

	try {
		return json(getGeminiBatch(jobId), { headers: NO_STORE });
	} catch (error) {
		if (error && !error.status) {
			console.error('[gemini-batches] unexpected read error');
			return json({ error: 'Internal server error.' }, { status: 500, headers: NO_STORE });
		}
		return errorResponse(error);
	}
}
