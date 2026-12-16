// Naming rules for AI agent batches. Pure module: no imports, no database access.

export const AGENT_PREFIX = '[agent] ';

// 1-16 characters: letters/digits first, then letters, digits, space, dot,
// underscore or hyphen. No trailing space.
const CREDIT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,15}$/;

/**
 * Build the translator_name a batch line is stored under, or return null when
 * the name is not a short, clean identifier.
 */
export function agentCredit(name) {
	if (typeof name !== 'string' || !name.trim() || name.endsWith(' ')) return null;
	return CREDIT_NAME.test(name) ? AGENT_PREFIX + name : null;
}

/**
 * True only for names the system itself writes: agent batches, bot runs and
 * draft lines. Everything else is treated as human work, including '',
 * '[import] ...' and '[seed] ...': unknown, imported or seeded text may be
 * human work, so it is protected from automatic replacement.
 */
export function isMachineName(translatorName) {
	if (typeof translatorName !== 'string') return false;
	return translatorName.startsWith(AGENT_PREFIX) || translatorName.startsWith('[BOT] ') || translatorName === 'ai-draft';
}

/** True for nicknames that impersonate a machine or a system prefix. */
export function isReservedNickname(nickname) {
	if (typeof nickname !== 'string') return false;
	const trimmed = nickname.trim().toLowerCase();
	return trimmed.startsWith('[agent]') || trimmed.startsWith('[bot]') || trimmed === 'ai-draft';
}
