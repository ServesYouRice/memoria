import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { enqueueOutboxJobs } from "@/lib/outbox/enqueue";
import { accountExportStaleWindowMs } from "./constants";

/** The build job, as far as the names of its archives need it. */
export interface BuildJobAttempts {
  id: string;
  attempts: number;
  maxAttempts: number;
}

interface ExportFiles {
  id: string;
  userId: string;
  storageMode: string;
}

export const buildJobDedupeKey = (exportId: string) =>
  `account-export.build:${exportId}`;

/** Every attempt writes its own object, so none can overwrite another's. */
export function attemptStorageKey(
  accountExport: Pick<ExportFiles, "id" | "userId">,
  jobId: string,
  attempt: number,
) {
  return `account-exports/${accountExport.userId}/${accountExport.id}/${jobId}-${attempt}.jsonl.gz`;
}

/**
 * Queues the deletion of every archive the attempts at an export may have
 * left. A worker that dies between its upload and the row's completion leaves
 * a file the row does not name, so the names are rebuilt from the job. Call it
 * in the transaction that closes the row: from then on no attempt can start or
 * install its archive.
 *
 * Each name is deleted now and once more after the last running attempt must
 * have ended, so a late upload does not bring the file back. A replayed job
 * counts from zero again, hence every number up to `maxAttempts`. Deleting a
 * file that does not exist is no error.
 */
export async function enqueueAttemptFileDeletion(
  tx: Prisma.TransactionClient,
  input: {
    accountExport: ExportFiles;
    job: BuildJobAttempts;
    reason: "closed" | "cancelled" | "account";
    /** The archive the row itself names; its own job deletes it. */
    keepStorageKey?: string | null;
  },
) {
  const { accountExport, job, reason } = input;
  const afterLastAttempt = new Date(
    Date.now() + accountExportStaleWindowMs() + 60_000,
  );
  const numbers = Array.from(
    { length: Math.max(job.attempts, job.maxAttempts) },
    (_, index) => index + 1,
  );
  await enqueueOutboxJobs(
    tx,
    numbers.flatMap((attempt) => {
      const storageKey = attemptStorageKey(accountExport, job.id, attempt);
      if (storageKey === input.keepStorageKey) return [];
      const dedupeKey = `account-export.attempt-delete:${reason}:${accountExport.id}:${job.id}-${attempt}`;
      const payload = { storageMode: accountExport.storageMode, storageKey };
      return [
        { type: "account-export.delete", dedupeKey, payload },
        {
          type: "account-export.delete",
          dedupeKey: `${dedupeKey}:late`,
          payload,
          nextRunAt: afterLastAttempt,
        },
      ];
    }),
  );
}

/** The same for exports closed outside their build job, which is looked up. */
export async function enqueueExportFileDeletion(
  tx: Prisma.TransactionClient | PrismaClient,
  exports: (ExportFiles & {
    startedAt: Date | null;
    storageKey: string | null;
  })[],
  reason: "cancelled" | "account",
) {
  // An export that never started has no file, and once closed never will.
  const started = exports.filter((entry) => entry.startedAt);
  if (started.length === 0) return;
  const jobs = await tx.outboxJob.findMany({
    where: {
      dedupeKey: { in: started.map(({ id }) => buildJobDedupeKey(id)) },
    },
    select: { id: true, dedupeKey: true, attempts: true, maxAttempts: true },
  });
  const byKey = new Map(jobs.map((job) => [job.dedupeKey, job]));
  for (const accountExport of started) {
    const job = byKey.get(buildJobDedupeKey(accountExport.id));
    if (!job) continue;
    await enqueueAttemptFileDeletion(tx, {
      accountExport,
      job,
      reason,
      keepStorageKey: accountExport.storageKey,
    });
  }
}
