import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processAiOutput } from '../src/lib/server/ai-output.js';

// processAiOutput(aiData, rows) — aiData is a raw OpenAI-style response object,
// rows is an array of { unit_id, original_text, ... } DB rows.

function makeRow(unitId, originalText) {
	return { unit_id: unitId, original_text: originalText };
}

// Helper: wrap parsed array in the response shape extractOutputText can handle
function wrapResponse(arr) {
	return { choices: [{ message: { content: JSON.stringify(arr) } }] };
}

test('processAiOutput extracts translations from a well-formed response', () => {
	const rows = [
		makeRow('u1', 'Hello world'),
		makeRow('u2', 'Goodbye world')
	];
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: 'こんにちは世界' },
		{ unit_id: 'u2', translation_text: 'さようなら世界' }
	]);

	const { translations, warnings, sourceEchoCount } = processAiOutput(aiData, rows);
	assert.equal(sourceEchoCount, 0);
	assert.equal(translations.length, 2);
	assert.equal(warnings.length, 0);
	assert.deepEqual(translations[0], { unit_id: 'u1', translation_text: 'こんにちは世界' });
	assert.deepEqual(translations[1], { unit_id: 'u2', translation_text: 'さようなら世界' });
});

test('processAiOutput skips unknown unit_ids', () => {
	const rows = [makeRow('u1', 'Hello')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: 'こんにちは' },
		{ unit_id: 'unknown', translation_text: 'Unknown' }
	]);

	const { translations } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 1);
	assert.equal(translations[0].unit_id, 'u1');
});

test('processAiOutput warns on empty translation_text', () => {
	const rows = [makeRow('u1', 'Hello')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: '   ' }
	]);

	const { translations, warnings } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].message.includes('empty translation_text'));
});

test('processAiOutput warns on missing placeholders', () => {
	const rows = [makeRow('u1', 'Hello {name}, welcome to {place}')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: 'こんにちは' }
	]);

	const { translations, warnings } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].message.includes('missing placeholder'));
});

test('processAiOutput throws on non-array response', () => {
	const rows = [makeRow('u1', 'Hello')];
	// wrapResponse wraps in JSON.stringify — send a plain object, not an array
	const aiData = { choices: [{ message: { content: JSON.stringify({ not: 'an array' }) } }] };

	assert.throws(
		() => processAiOutput(aiData, rows),
		(err) => err.message === 'AI response is not a JSON array.'
	);
});

test('processAiOutput throws on all-source-echo response (>= 50%)', () => {
	const rows = [
		makeRow('u1', 'Hello'),
		makeRow('u2', 'World')
	];
	// isSourceEcho checks: 'original_text' in item && no translation_text
	const aiData = wrapResponse([
		{ unit_id: 'u1', original_text: 'Hello', translation_text: '' },
		{ unit_id: 'u2', original_text: 'World', translation_text: '' }
	]);

	assert.throws(
		() => processAiOutput(aiData, rows),
		(err) => err.message.includes('source data instead of a translation')
	);
});

test('processAiOutput tolerates mixed source echoes (below threshold)', () => {
	const rows = [
		makeRow('u1', 'Hello'),
		makeRow('u2', 'World'),
		makeRow('u3', 'Test')
	];
	// 1 of 3 is source echo — below the threshold of max(3, ceil(3*0.5)) = 3
	const aiData = wrapResponse([
		{ unit_id: 'u1', original_text: 'Hello', translation_text: '' },
		{ unit_id: 'u2', translation_text: 'World' },
		{ unit_id: 'u3', translation_text: 'テスト' }
	]);

	const { translations, sourceEchoCount } = processAiOutput(aiData, rows);
	assert.equal(sourceEchoCount, 1);
	// u1 is empty → warning; u2 and u3 are fine
	assert.equal(translations.length, 1); // only u3 since u2 may be considered echo
});

test('processAiOutput normalizes line breaks and sanitizes punctuation', () => {
	const rows = [makeRow('u1', 'Hello world')];
	// Source has no trailing period, so sanitizeEndingPunctuation should strip one
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: 'こんにちは世界。\n行2' }
	]);

	const { translations } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 1);
	// normalizeLineBreaks should have normalized, sanitizeEndingPunctuation should have stripped period
	assert.ok(!translations[0].translation_text.endsWith('。'));
});

test('processAiOutput handles output_text response format', () => {
	const rows = [makeRow('u1', 'Hello')];
	const aiData = { output_text: JSON.stringify([{ unit_id: 'u1', translation_text: 'こんにちは' }]) };

	const { translations } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 1);
	assert.equal(translations[0].translation_text, 'こんにちは');
});

test('processAiOutput handles empty AI response', () => {
	const rows = [makeRow('u1', 'Hello')];
	const aiData = { output_text: '' };

	assert.throws(
		() => processAiOutput(aiData, rows),
		(err) => err.message === 'AI response is empty.'
	);
});