import { Prisma, type PrismaClient } from "@/generated/prisma/client";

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

export function isFileDeletion(type: string): boolean {
  return (FILE_DELETION_JOBS as readonly string[]).includes(type);
}

/** The tries a job of this type gets unless its caller says otherwise. */
export function defaultMaxAttempts(type: string): number | undefined {
  return isFileDeletion(type) ? FILE_DELETION_ATTEMPTS : undefined;
}

/** What the operations endpoint writes on a job a person cancelled. */
export const OPERATOR_CANCELLED = "Cancelled by operator.";

/**
 * Gives deletions queued with fewer tries, by an earlier version, today's
 * patience, and starts those that had given up again. A job a person cancelled
 * stays cancelled. Each job is raised once: at the full number of tries it no
 * longer matches, so one that gives up again stays a dead letter. A running
 * job is left for the next call, because its worker still counts by the old
 * number. The handlers check that a file is not in use before deleting it.
 */
export async function resumeFileDeletions(
  prisma: PrismaClient,
): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "OutboxJob"
    SET "maxAttempts" = ${FILE_DELETION_ATTEMPTS},
        "attempts" = CASE "status" WHEN 'DEAD' THEN 0 ELSE "attempts" END,
        "nextRunAt" = CASE "status" WHEN 'DEAD' THEN NOW() ELSE "nextRunAt" END,
        "status" = 'PENDING',
        "updatedAt" = NOW()
    WHERE "type" IN (${Prisma.join([...FILE_DELETION_JOBS])})
      AND "maxAttempts" < ${FILE_DELETION_ATTEMPTS}
      AND (
        "status" = 'PENDING'
        OR (
          "status" = 'DEAD'
          AND "lastError" IS DISTINCT FROM ${OPERATOR_CANCELLED}
        )
      )
  `;
}
