import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTranslationArray, isSourceEcho, hasMissingPlaceholders, extractPlaceholders, normalizeLineBreaks, processTranslationItems } from '../src/lib/server/ai-output.js';

test('parseTranslationArray handles plain JSON array', () => {
	const result = parseTranslationArray('[{"unit_id":"u1","translation_text":"Hello"}]');
	assert.deepEqual(result, [{ unit_id: 'u1', translation_text: 'Hello' }]);
});

test('parseTranslationArray strips markdown fences', () => {
	const result = parseTranslationArray('```json\n[{"unit_id":"u1","translation_text":"Hello"}]\n```');
	assert.deepEqual(result, [{ unit_id: 'u1', translation_text: 'Hello' }]);
});

test('parseTranslationArray finds array in surrounding text', () => {
	const result = parseTranslationArray('Here is the result:\n[{"unit_id":"u1","translation_text":"Hello"}]\nDone.');
	assert.deepEqual(result, [{ unit_id: 'u1', translation_text: 'Hello' }]);
});

test('parseTranslationArray throws on non-array', () => {
	assert.throws(() => parseTranslationArray('{"unit_id":"u1"}'), /not a JSON array/);
});

test('isSourceEcho detects identical text', () => {
	const originals = new Map([['u1', 'こんにちは']]);
	assert.equal(isSourceEcho({ unit_id: 'u1', translation_text: 'こんにちは' }, originals), true);
});

test('isSourceEcho allows different text', () => {
	const originals = new Map([['u1', 'こんにちは']]);
	assert.equal(isSourceEcho({ unit_id: 'u1', translation_text: 'Hello' }, originals), false);
});

test('hasMissingPlaceholders detects missing {name}', () => {
	assert.equal(hasMissingPlaceholders('{name} is here', 'someone is here'), true);
});

test('hasMissingPlaceholders passes when placeholders present', () => {
	assert.equal(hasMissingPlaceholders('{name} is here', '{name} is here too'), false);
});

test('hasMissingPlaceholders detects missing %s', () => {
	assert.equal(hasMissingPlaceholders('Hello %s', 'Hello world'), true);
});

test('extractPlaceholders finds curly braces', () => {
	const result = extractPlaceholders('{name} and {age}');
	assert.ok(result.includes('{name}'));
	assert.ok(result.includes('{age}'));
});

test('extractPlaceholders finds printf style', () => {
	const result = extractPlaceholders('Hello %s, you have %d messages');
	assert.ok(result.includes('%s'));
	assert.ok(result.includes('%d'));
});

test('normalizeLineBreaks converts to LF', () => {
	assert.equal(normalizeLineBreaks('a\r\nb', 'x\ny'), 'a\nb');
});

test('normalizeLineBreaks converts to CRLF when source uses CRLF', () => {
	assert.equal(normalizeLineBreaks('a\nb', 'x\r\ny'), 'a\r\nb');
});

test('processTranslationItems returns correct translations and warnings', () => {
	const parsed = [
		{ unit_id: 'u1', translation_text: 'Hello' },
		{ unit_id: 'u2', translation_text: 'こんにちは' },
		{ unit_id: 'u3', translation_text: '' }
	];
	const byId = new Map([
		['u1', { original_text: 'こんにちは', revision: 1 }],
		['u2', { original_text: 'さようなら', revision: 1 }],
		['u3', { original_text: 'test', revision: 1 }]
	]);
	const { translations, warnings, sourceEchoCount } = processTranslationItems(parsed, byId);
	assert.equal(translations.length, 1);
	assert.equal(translations[0].unit_id, 'u1');
	assert.equal(warnings.length, 2);
	assert.equal(sourceEchoCount, 1);
	assert.ok(warnings.some(w => w.code === 'source_echo'));
	assert.ok(warnings.some(w => w.code === 'empty'));
});

test('processTranslationItems warns on missing placeholders', () => {
	const parsed = [{ unit_id: 'u1', translation_text: 'Hello world' }];
	const byId = new Map([['u1', { original_text: 'Hello {name}', revision: 1 }]]);
	const { translations, warnings } = processTranslationItems(parsed, byId);
	assert.equal(translations.length, 1);
	assert.ok(warnings.some(w => w.code === 'missing_placeholders'));
});