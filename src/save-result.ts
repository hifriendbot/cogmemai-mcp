/**
 * What a save reply says about whether anything was stored (3.35.0).
 *
 * The server can answer 200 and still not store the memory, for example when
 * the text holds a word on the account owner's never-store list:
 * {stored: false, blocked: true, reason: 'never_store', message: '...'}.
 * That answer is final. It is not an error to retry, and it is not a save.
 */

/** The server's message when a save was refused, or null when the reply does not say so. */
export function notSaved(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  if (r.stored !== false) return null;
  return typeof r.message === 'string' && r.message ? r.message : 'the server did not save it';
}

/** True for the error an update gets when the new text is on the never-store list. */
export function refusedUpdate(err: unknown): boolean {
  return err instanceof Error && /never-store list/i.test(err.message);
}
