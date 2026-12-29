/**
 * Jobs that delete a stored file: an upload, a canvas preview, an account
 * export, or what an abandoned direct upload left. Often the row that named
 * the file is already gone (a deleted canvas or account), so nobody else ever
 * looks for it: a job that gives up leaves the file until a person replays it.
 */
export const FILE_DELETION_JOBS = [
  "upload.delete",
  "upload.direct.expire",
  "thumbnail.delete",
  "account-export.delete",
] as const;

/**
 * Pauses double from a second and stay at an hour from the 13th on, so this
 * many tries last two days.
 */
export const FILE_DELETION_ATTEMPTS = 60;

/** From this many failures (about two minutes) a deletion raises an alert. */
export const FILE_DELETION_ALERT_ATTEMPTS = 8;

/** The tries a job of this type gets unless its caller says otherwise. */
export function defaultMaxAttempts(type: string): number | undefined {
  return (FILE_DELETION_JOBS as readonly string[]).includes(type)
    ? FILE_DELETION_ATTEMPTS
    : undefined;
}
