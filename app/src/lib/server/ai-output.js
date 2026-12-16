/**
 * Shared output parsing for AI-generated translation responses.
 * Extracted from the inline parsing in ai-translate/+server.js completeAiJob
 * so that both the web route and the Gemini batch runner reuse the same logic.
 */

import {
	extractOutputText,
	isSourceEcho,
	missingPlaceholders,
	normalizeLineBreaks,
	parseJsonText,
	readTranslationText,
	responseKeys,
	sanitizeEndingPunctuation
} from '$lib/server/ai-client.js';

/**
 * Parse a raw AI response object (as returned by requestAi → aiResult.data)
 * into an array of translation items, applying the full validation pipeline:
 *
 *  1. extractOutputText → parseJsonText  (handles all response shapes + fences)
 *  2. Array check
 *  3. Source-echo threshold (≥50 % or ≥3)
 *  4. Per-item: readTranslationText, empty skip, sanitizeEndingPunctuation
 *     (wrapping normalizeLineBreaks), missingPlaceholders
 *
 * @param {object} aiData   – the raw response body from requestAi (aiResult.data)
 * @param {Array}  rows     – the unit rows that were sent to the AI
 *                            (each must carry unit_id and original_text)
 * @returns {{ translations: Array<{unit_id: string, translation_text: string}>, warnings: Array<{unit_id: string, message: string}>, sourceEchoCount: number }}
 */
export function processAiOutput(aiData, rows) {
	const parsed = parseJsonText(extractOutputText(aiData));
	if (!Array.isArray(parsed)) {
		throw new Error('AI response is not a JSON array.');
	}

	const sourceEchoes = parsed.filter(isSourceEcho).length;
	if (sourceEchoes >= Math.max(3, Math.ceil(parsed.length * 0.5))) {
		throw new Error(
			'The AI returned the source data instead of a translation. Run it again or reduce the number of requested rows.'
		);
	}

	const byId = new Map(rows.map((row) => [String(row.unit_id), row]));
	const translations = [];
	const warnings = [];

	for (const item of parsed) {
		const unitId = String(item?.unit_id ?? '').trim();
		const row = byId.get(unitId);
		if (!row) continue;

		let translationText = readTranslationText(item).trim();
		if (!translationText) {
			warnings.push({
				unit_id: unitId,
				message: `empty translation_text (keys: ${responseKeys(item)})`,
				code: 'empty'
			});
			continue;
		}

		translationText = sanitizeEndingPunctuation(
			row.original_text,
			normalizeLineBreaks(row.original_text, translationText)
		);

		const missing = missingPlaceholders(row.original_text, translationText);
		if (missing.length) {
			warnings.push({
				unit_id: unitId,
				message: `missing placeholder: ${missing.join(', ')}`,
				code: 'missing_placeholder',
				rejected_text: translationText
			});
			continue;
		}

		translations.push({ unit_id: unitId, translation_text: translationText });
	}

	return { translations, warnings, sourceEchoCount: sourceEchoes };
}