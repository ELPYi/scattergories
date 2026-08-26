export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function sanitizeNickname(name: string): string {
  return name.trim().slice(0, 20).replace(/[<>"'&]/g, '');
}

/**
 * Canonical form used for duplicate detection and the starts-with-letter rule.
 *
 * This is the authoritative implementation - the client mirrors it in
 * client/src/lib/normalize.ts for display hints only, and never for scoring.
 *
 * Accents are folded rather than stripped: the previous /[^a-z0-9\s]/ filter
 * deleted every non-ASCII character, so "Emile" typed with an acute accent
 * collapsed to "mile", failed the starts-with-E check, and scored zero.
 */
export function normalizeAnswer(answer: string): string {
  return answer
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
