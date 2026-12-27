import { closeSync, openSync, utimesSync } from "fs";

// The scheduler and the workers answer no HTTP requests, so they show that
// they still make progress by touching a file. scripts/check-heartbeat.sh
// reads its age; it uses the same default path.
export const heartbeatFile = () =>
  process.env.HEARTBEAT_FILE || "/tmp/memoria-heartbeat";

/**
 * Returns a function to call after every step of progress. It touches the
 * file at most once a second. A file that cannot be written never stops the
 * process: `onError` hears about the first failure in a row, and the check
 * reports the stale file.
 *
 * @param {(error: unknown) => void} onError
 */
export function createHeartbeat(onError) {
  const file = heartbeatFile();
  let lastAt = -Infinity;
  let failing = false;
  return () => {
    const elapsed = performance.now();
    if (elapsed - lastAt < 1_000) return;
    lastAt = elapsed;
    try {
      const now = new Date();
      try {
        // Changing the time alone also works on a full disk.
        utimesSync(file, now, now);
      } catch {
        closeSync(openSync(file, "a"));
        utimesSync(file, now, now);
      }
      failing = false;
    } catch (error) {
      if (!failing) onError(error);
      failing = true;
    }
  };
}
