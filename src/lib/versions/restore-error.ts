/**
 * What a restore tells the person.
 *
 * IMP-160 — a restore stops before any change when the state it would replace
 * cannot be saved as a version first; the server marks that with this code.
 *
 * @module lib/versions/restore-error
 */

export const VERSION_HISTORY_FULL = "version-history-full";

/** True when a restore stopped because the current state could not be saved. */
export function isVersionHistoryFull(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === VERSION_HISTORY_FULL
  );
}

/**
 * Said after a restore that left out cards now on another canvas; null when
 * everything came back.
 */
export function movedCardsNotice(count: number | undefined): string | null {
  if (!count) return null;
  return count === 1
    ? "Restored. 1 card was moved to another canvas since this version, so it stays there."
    : `Restored. ${count} cards were moved to another canvas since this version, so they stay there.`;
}
