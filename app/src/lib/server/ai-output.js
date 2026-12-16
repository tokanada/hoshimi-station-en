/**
 * Shared output parsing for AI-generated translation responses.
 * Extracted from the inline parsing in ai-translate/+server.js so that
 * the Gemini batch runner can reuse the same validation logic.
 */

/**
 * Parse a raw AI response into an array of {unit_id, translation_text} items.
 * Handles the common wrapping patterns (markdown fences, extra text).
 * @param {string} text - raw response body
 * @returns {Array<{unit_id: string, translation_text: string}>}
 */
export function parseTranslationArray(text) {
	// Strip markdown fences
	let cleaned = text.trim();
	if (cleaned.startsWith('```')) {
		cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
	}
	// Try to find a JSON array in the text
	const arrMatch = cleaned.match(/\[[\s\S]*\]/);
	if (arrMatch) {
		try {
			const parsed = JSON.parse(arrMatch[0]);
			if (Array.isArray(parsed)) return parsed;
		} catch { /* fall through */ }
	}
	// Fallback: try parsing the whole thing
	const parsed = JSON.parse(cleaned);
	if (!Array.isArray(parsed)) throw new Error('AI response is not a JSON array.');
	return parsed;
}

/**
 * Check if a translated item is a source echo (translation identical to original).
 * @param {{unit_id?: string, translation_text?: string}} item
 * @param {Map<string, string>} originalTexts - map of unit_id to original_text
 * @returns {boolean}
 */
export function isSourceEcho(item, originalTexts) {
	const unitId = String(item?.unit_id ?? '').trim();
	const translation = String(item?.translation_text ?? '').trim();
	const original = originalTexts.get(unitId);
	if (!original) return false;
	return translation === original.trim();
}

/**
 * Check if placeholders in the translation are missing compared to the original.
 * @param {string} original - source text
 * @param {string} translation - translated text
 * @returns {boolean} true if placeholders are missing
 */
export function hasMissingPlaceholders(original, translation) {
	const origPlaceholders = extractPlaceholders(original);
	const transPlaceholders = extractPlaceholders(translation);
	return origPlaceholders.some(p => !transPlaceholders.includes(p));
}

/**
 * Extract placeholder patterns like {name}, %s, {{var}} from text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractPlaceholders(text) {
	const placeholders = [];
	// {name} style
	const curly = text.match(/\{[^}]+\}/g);
	if (curly) placeholders.push(...curly);
	// %s, %d style
	const printf = text.match(/%[sdif]/g);
	if (printf) placeholders.push(...printf);
	// {{var}} style
	const mustache = text.match(/\{\{[^}]+\}\}/g);
	if (mustache) placeholders.push(...mustache);
	return placeholders;
}

/**
 * Normalize line breaks to match source layout.
 * @param {string} text
 * @param {string} sourceText - the original text to match line break style
 * @returns {string}
 */
export function normalizeLineBreaks(text, sourceText) {
	// If source uses \r\n, normalize to \r\n; otherwise use \n
	if (sourceText.includes('\r\n')) {
		return text.replace(/\r?\n/g, '\r\n');
	}
	return text.replace(/\r\n/g, '\n');
}

/**
 * Process parsed translation items against the database rows.
 * Returns { translations, warnings, sourceEchoCount } where:
 * - translations: array of {unit_id, translation_text, original_text, revision}
 * - warnings: array of {unit_id, code, message}
 * - sourceEchoCount: number of items that were source echoes
 * @param {Array} parsed - parsed JSON array from AI
 * @param {Map<string, object>} byId - map of unit_id to row data (original_text, translation_text, revision)
 * @returns {{ translations: Array, warnings: Array, sourceEchoCount: number }}
 */
export function processTranslationItems(parsed, byId) {
	const translations = [];
	const warnings = [];
	let sourceEchoCount = 0;

	for (const item of parsed) {
		const unitId = String(item?.unit_id ?? '').trim();
		const row = byId.get(unitId);
		if (!row) continue;

		let translationText = String(item?.translation_text ?? '').trim();
		const originalText = String(row.original_text ?? '');

		// Check for source echo
		if (isSourceEcho(item, new Map([[unitId, originalText]]))) {
			sourceEchoCount++;
			warnings.push({ unit_id: unitId, code: 'source_echo', message: 'Translation is identical to the source text.' });
			continue;
		}

		// Check for empty translation
		if (!translationText) {
			warnings.push({ unit_id: unitId, code: 'empty', message: 'Translation is empty.' });
			continue;
		}

		// Normalize line breaks
		translationText = normalizeLineBreaks(translationText, originalText);

		// Check for missing placeholders
		if (hasMissingPlaceholders(originalText, translationText)) {
			warnings.push({ unit_id: unitId, code: 'missing_placeholders', message: 'Translation is missing placeholders from the source text.' });
		}

		translations.push({
			unit_id: unitId,
			translation_text: translationText,
			original_text: originalText,
			revision: row.revision
		});
	}

	return { translations, warnings, sourceEchoCount };
}