import { randomUUID } from 'node:crypto';
import { all, get, getDb, run } from '$lib/server/db.js';
import { gateMessage, validateForUnitId } from '$lib/server/gate.js';
import { normalizeLineBreaks } from '$lib/server/ai-client.js';
import { agentCredit, isMachineName } from '$lib/server/agent-names.js';

export const MAX_BATCH_LINES = 100;

const MAX_TRANSLATION_LENGTH = 20000;

// adapter-node rejects request bodies over its BODY_SIZE_LIMIT (default 512 KiB) with a bare
// 413 before the handler runs. Cap the total serialized request well under that so oversized
// batches fail with a clear JSON error instead.
export const MAX_REQUEST_BYTES = 400 * 1024;

function bad(message) {
	throw Object.assign(new Error(message), { status: 400 });
}

function notFound(message) {
	throw Object.assign(new Error(message), { status: 404 });
}

/**
 * Reject the whole call before any line is touched: the agent name must be a
 * clean short identifier and every line must carry well-formed fields.
 */
function validateRequest({ agent, translations, overwrite_human }) {
	const credit = agentCredit(agent);
	if (!credit) {
		bad('agent must be a non-empty name of at most 16 characters made of letters, digits, spaces, dots, underscores or hyphens.');
	}
	if (!Array.isArray(translations) || translations.length < 1 || translations.length > MAX_BATCH_LINES) {
		bad(`translations must be an array of 1 to ${MAX_BATCH_LINES} lines.`);
	}
	if (overwrite_human !== undefined && typeof overwrite_human !== 'boolean') {
		bad('overwrite_human must be a boolean when it is given.');
	}
	const requestBytes = Buffer.byteLength(JSON.stringify({ agent, translations, overwrite_human }), 'utf8');
	if (requestBytes > MAX_REQUEST_BYTES) {
		bad(`the request is too large: ${requestBytes} bytes serialized; the limit is ${MAX_REQUEST_BYTES} bytes. Split the batch into smaller calls.`);
	}
	translations.forEach((line, index) => {
		const fail = (detail) => bad(`Line ${index}: ${detail}`);
		if (!line || typeof line !== 'object' || Array.isArray(line)) fail('must be an object.');
		if (typeof line.unit_id !== 'string' || !line.unit_id.trim()) fail('unit_id must be a non-empty string.');
		if (typeof line.translation_text !== 'string') fail('translation_text must be a string.');
		if (line.translation_text.length > MAX_TRANSLATION_LENGTH) fail(`translation_text must be at most ${MAX_TRANSLATION_LENGTH} characters.`);
		if (!Number.isInteger(line.base_revision)) fail('base_revision must be an integer.');
		if (typeof line.base_original_text !== 'string') fail('base_original_text must be a string.');
		if (line.base_translation_text !== undefined && typeof line.base_translation_text !== 'string') {
			fail('base_translation_text must be a string when it is given.');
		}
	});
	return credit;
}

/**
 * One batch line, judged in the order below. Returns exactly one outcome.
 */
function applyLine(line, credit, overwriteHuman, batchId) {
	const unit = get('SELECT * FROM translation_units WHERE unit_id = $id', { $id: line.unit_id });
	if (!unit) return { outcome: 'rejected', code: 'not_found', reason: 'the unit does not exist.' };
	if (unit.original_text !== line.base_original_text) {
		return { outcome: 'rejected', code: 'stale', reason: 'the source text changed since the snapshot was taken; reload the latest content.' };
	}
	// Line breaks are normalized first, against the source's line-break layout, so the
	// blank check and the length limit both judge the text that would actually be saved.
	const text = normalizeLineBreaks(unit.original_text ?? '', line.translation_text);
	if (!text.trim()) return { outcome: 'rejected', code: 'empty', reason: 'translation_text must not be blank.' };
	if (text.length > MAX_TRANSLATION_LENGTH) {
		return {
			outcome: 'rejected',
			code: 'too_long',
			reason: `the translated text is ${text.length} characters after line-break normalization; at most ${MAX_TRANSLATION_LENGTH} characters are allowed.`
		};
	}
	// The stored text already equals what the line would save: treat as unchanged,
	// so a retry after a timeout is harmless. Nothing is written, not even the credit.
	if (unit.translation_text.trim() && unit.translation_text === text) return { outcome: 'unchanged' };
	// Everything unknown is human work: an empty or '[import] ...' translator name is
	// protected. Only names the system itself wrote (agent batches, bots, drafts)
	// may be replaced without the overwrite flag.
	if (unit.translation_text.trim() && !isMachineName(unit.translator_name) && overwriteHuman !== true) {
		return {
			outcome: 'rejected',
			code: 'human_edited',
			reason: 'this line was edited by a person; pass overwrite_human with a matching base_translation_text to replace it.'
		};
	}
	if (unit.revision !== line.base_revision) {
		return { outcome: 'rejected', code: 'stale', reason: 'the line was changed since the snapshot was taken; reload the latest content.' };
	}
	// Replacing an existing translation always requires the snapshot to match it,
	// whether or not overwrite_human was given. Filling a blank line needs no
	// base_translation_text.
	if (unit.translation_text.trim()) {
		if (line.base_translation_text === undefined) {
			return {
				outcome: 'rejected',
				code: 'stale',
				reason: 'base_translation_text must be supplied to replace a line; reload the latest content.'
			};
		}
		if (line.base_translation_text !== unit.translation_text) {
			return {
				outcome: 'rejected',
				code: 'stale',
				reason: 'base_translation_text does not match the current translation; reload the latest content.'
			};
		}
	}
	const gate = validateForUnitId(line.unit_id, text);
	if (gate && !gate.ok) return { outcome: 'rejected', code: 'gate_failed', reason: gateMessage(gate) };

	run(`UPDATE translation_units
		SET translation_text = $translation_text, status = 'translated', translator_name = $translator_name, updated_at = datetime('now')
		WHERE unit_id = $id`, { $id: line.unit_id, $translation_text: text, $translator_name: credit });
	const stored = get('SELECT updated_at, revision FROM translation_units WHERE unit_id = $id', { $id: line.unit_id });
	run(`INSERT INTO agent_batch_lines
		(batch_id, unit_id, original_text, previous_text, previous_status, previous_translator_name, translation_text, translator_name, saved_at, previous_updated_at)
		VALUES ($batch_id, $unit_id, $original_text, $previous_text, $previous_status, $previous_translator_name, $translation_text, $translator_name, $saved_at, $previous_updated_at)`,
		{
			$batch_id: batchId,
			$unit_id: line.unit_id,
			$original_text: unit.original_text ?? '',
			$previous_text: unit.translation_text ?? '',
			$previous_status: unit.status ?? '',
			$previous_translator_name: unit.translator_name ?? '',
			$translation_text: text,
			$translator_name: credit,
			$saved_at: stored.updated_at,
			$previous_updated_at: unit.updated_at
		});
	return {
		outcome: 'saved',
		unit_id: line.unit_id,
		translation_text: text,
		revision: stored.revision,
		warnings: gate?.warnings ?? [],
		pending_suggestion: Boolean(get('SELECT 1 FROM ai_suggestions WHERE unit_id = $id AND accepted_at IS NULL', { $id: line.unit_id }))
	};
}

export function saveBatch({ agent, translations, overwrite_human } = {}) {
	const credit = validateRequest({ agent, translations, overwrite_human });
	const overwriteHuman = overwrite_human === true;
	const batchId = randomUUID();
	const db = getDb();
	const results = { saved: [], unchanged: [], rejected: [] };
	const seen = new Set();
	// Save inside the caller's transaction when there is one, so the whole save
	// rolls back together with it.
	const ownTransaction = !db.isTransaction;
	if (ownTransaction) db.exec('BEGIN IMMEDIATE');
	try {
		for (const line of translations) {
			if (seen.has(line.unit_id)) {
				results.rejected.push({ unit_id: line.unit_id, code: 'duplicate', reason: 'unit_id appears more than once in this batch.' });
				continue;
			}
			seen.add(line.unit_id);
			const result = applyLine(line, credit, overwriteHuman, batchId);
			if (result.outcome === 'saved') {
				results.saved.push({
					unit_id: result.unit_id,
					translation_text: result.translation_text,
					revision: result.revision,
					warnings: result.warnings,
					pending_suggestion: result.pending_suggestion
				});
			} else if (result.outcome === 'unchanged') {
				results.unchanged.push({ unit_id: line.unit_id });
			} else {
				results.rejected.push({ unit_id: line.unit_id, code: result.code, reason: result.reason });
			}
		}
		// The batch only exists once it holds at least one saved line.
		if (results.saved.length) {
			run(`INSERT INTO agent_batches (batch_id, agent, overwrite_human, created_at)
				VALUES ($batch_id, $agent, $overwrite_human, datetime('now'))`,
				{ $batch_id: batchId, $agent: credit, $overwrite_human: overwriteHuman ? 1 : 0 });
		}
		if (ownTransaction) db.exec('COMMIT');
	} catch (error) {
		if (ownTransaction) db.exec('ROLLBACK');
		throw error;
	}
	return {
		ok: true,
		batch_id: results.saved.length ? batchId : null,
		agent: credit,
		counts: { saved: results.saved.length, unchanged: results.unchanged.length, rejected: results.rejected.length },
		saved: results.saved,
		unchanged: results.unchanged,
		rejected: results.rejected
	};
}

export function undoBatch(batchId) {
	if (typeof batchId !== 'string' || !batchId.trim()) bad('batch_id must be a non-empty string.');
	const batch = get('SELECT * FROM agent_batches WHERE batch_id = $id', { $id: batchId });
	if (!batch) notFound(`batch ${batchId} was not found.`);
	const batchRowId = batch.id;
	const db = getDb();
	const restored = [];
	const skipped = [];
	const ownTransaction = !db.isTransaction;
	if (ownTransaction) db.exec('BEGIN IMMEDIATE');
	try {
		const lines = all('SELECT * FROM agent_batch_lines WHERE batch_id = $id ORDER BY rowid', { $id: batchId });
		for (const line of lines) {
			if (line.undone_at) {
				skipped.push({ unit_id: line.unit_id, code: 'already_undone', reason: 'this line was already undone.' });
				continue;
			}
			const unit = get('SELECT * FROM translation_units WHERE unit_id = $id', { $id: line.unit_id });
			if (!unit) {
				skipped.push({ unit_id: line.unit_id, code: 'not_found', reason: 'the unit no longer exists.' });
				continue;
			}
			// The revision column is deliberately NOT compared: the nightly import rebuilds
			// translation_units and resets revision to 0, while text, translator name and
			// updated_at survive the rebuild. Compare those instead.
			const changedSince = unit.translation_text !== line.translation_text
				|| unit.translator_name !== line.translator_name
				|| unit.original_text !== line.original_text
				|| unit.updated_at !== line.saved_at
				|| Boolean(get(`SELECT 1
					FROM agent_batch_lines newer
					JOIN agent_batches newer_batch ON newer_batch.batch_id = newer.batch_id
					WHERE newer.unit_id = $unit_id AND newer_batch.id > $batch_row_id AND newer.undone_at IS NULL`,
					{ $unit_id: line.unit_id, $batch_row_id: batchRowId }));
			if (changedSince) {
				skipped.push({ unit_id: line.unit_id, code: 'changed_since', reason: 'the line was changed after this batch saved it, or a newer batch owns it.' });
				continue;
			}
			run(`UPDATE translation_units
				SET translation_text = $previous_text, status = $previous_status, translator_name = $previous_translator_name, updated_at = $previous_updated_at
				WHERE unit_id = $id`,
				{
					$id: line.unit_id,
					$previous_text: line.previous_text,
					$previous_status: line.previous_status,
					$previous_translator_name: line.previous_translator_name,
					$previous_updated_at: line.previous_updated_at
				});
			run(`UPDATE agent_batch_lines SET undone_at = datetime('now') WHERE batch_id = $batch_id AND unit_id = $unit_id`,
				{ $batch_id: batchId, $unit_id: line.unit_id });
			restored.push({ unit_id: line.unit_id, translation_text: line.previous_text });
		}
		// The batch is marked undone the first time at least one of its lines is restored.
		if (restored.length) {
			run(`UPDATE agent_batches SET undone_at = datetime('now') WHERE batch_id = $id AND undone_at IS NULL`, { $id: batchId });
		}
		if (ownTransaction) db.exec('COMMIT');
	} catch (error) {
		if (ownTransaction) db.exec('ROLLBACK');
		throw error;
	}
	return {
		ok: true,
		batch_id: batchId,
		counts: { restored: restored.length, skipped: skipped.length },
		restored,
		skipped
	};
}

export function listBatches(limit = 50) {
	return all(`SELECT batch_id, agent, overwrite_human, created_at, undone_at,
		(SELECT COUNT(*) FROM agent_batch_lines l WHERE l.batch_id = b.batch_id) AS lines,
		(SELECT COUNT(*) FROM agent_batch_lines l WHERE l.batch_id = b.batch_id AND l.undone_at IS NOT NULL) AS lines_undone
		FROM agent_batches b
		ORDER BY datetime(created_at) DESC, id DESC
		LIMIT $limit`, { $limit: limit })
		.map((row) => ({ ...row, overwrite_human: Boolean(row.overwrite_human) }));
}
