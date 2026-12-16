import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

// Load the server modules the same way the API tests do: as data URLs, with
// bare-node module resolution replaced. No real database or network is used.
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const aiClientUrl = dataUrl(read('../src/lib/server/ai-client.js'));
const aiOutputUrl = dataUrl(read('../src/lib/server/ai-output.js')
	.replace("'$lib/server/ai-client.js'", JSON.stringify(aiClientUrl)));
const { processAiOutput } = await import(aiOutputUrl);

function makeRow(unitId, originalText) {
	return { unit_id: unitId, original_text: originalText };
}

function wrapResponse(arr) {
	return { choices: [{ message: { content: JSON.stringify(arr) } }] };
}

test('processAiOutput extracts translations from a well-formed response', () => {
	const rows = [makeRow('u1', 'Hello world'), makeRow('u2', 'Goodbye world')];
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
	const aiData = wrapResponse([{ unit_id: 'u1', translation_text: '   ' }]);

	const { translations, warnings } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].message.includes('empty translation_text'));
});

test('processAiOutput warns on missing placeholders', () => {
	const rows = [makeRow('u1', 'Hello {name}, welcome to {place}')];
	const aiData = wrapResponse([{ unit_id: 'u1', translation_text: 'こんにちは' }]);

	const { translations, warnings } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].message.includes('missing placeholder'));
});

test('processAiOutput throws on non-array response', () => {
	const rows = [makeRow('u1', 'Hello')];
	const aiData = { choices: [{ message: { content: JSON.stringify({ not: 'an array' }) } }] };

	assert.throws(() => processAiOutput(aiData, rows), (err) => err.message === 'AI response is not a JSON array.');
});

test('processAiOutput throws when at least 3 or half the items are source echoes', () => {
	const rows = [makeRow('u1', 'Hello'), makeRow('u2', 'World'), makeRow('u3', 'Test')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', original_text: 'Hello', translation_text: '' },
		{ unit_id: 'u2', original_text: 'World', translation_text: '' },
		{ unit_id: 'u3', original_text: 'Test', translation_text: '' }
	]);
	assert.throws(() => processAiOutput(aiData, rows), (err) => err.message.includes('source data instead of a translation'));
});

test('processAiOutput tolerates mixed source echoes below the threshold', () => {
	const rows = [makeRow('u1', 'Hello'), makeRow('u2', 'World'), makeRow('u3', 'Test')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', original_text: 'Hello', translation_text: '' },
		{ unit_id: 'u2', translation_text: 'World' },
		{ unit_id: 'u3', translation_text: 'テスト' }
	]);

	const { translations, warnings, sourceEchoCount } = processAiOutput(aiData, rows);
	assert.equal(sourceEchoCount, 1);
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].unit_id, 'u1');
	assert.equal(translations.length, 2);
});

test('processAiOutput normalizes line breaks and sanitizes ending punctuation', () => {
	const rows = [makeRow('u1', 'Hello world'), makeRow('u2', 'Hello\\nWorld')];
	const aiData = wrapResponse([
		{ unit_id: 'u1', translation_text: 'こんにちは世界.' },
		{ unit_id: 'u2', translation_text: 'こんにちは\n世界' }
	]);

	const { translations } = processAiOutput(aiData, rows);
	assert.equal(translations.length, 2);
	assert.equal(translations[0].translation_text, 'こんにちは世界');
	assert.equal(translations[1].translation_text, 'こんにちは\\n世界');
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

	assert.throws(() => processAiOutput(aiData, rows), (err) => err.message === 'AI response is empty.');
});
