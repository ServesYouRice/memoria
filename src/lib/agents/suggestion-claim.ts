import {
  SuggestionStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { ConflictError } from "@/lib/errors";

/**
 * How long a claimed suggestion may stay EXECUTING before it counts as
 * interrupted. Every run ends well inside it (a webhook has 10 seconds), so
 * an older claim belongs to a process that died or to a webhook that failed.
 */
export const SUGGESTION_CLAIM_STALE_MS = 10 * 60_000;

function staleClaimBefore() {
  return new Date(Date.now() - SUGGESTION_CLAIM_STALE_MS);
}

/** Matches a suggestion whose run was interrupted. */
export function interruptedClaimWhere() {
  return {
    status: SuggestionStatus.EXECUTING,
    actedAt: { lt: staleClaimBefore() },
  } satisfies Prisma.SuggestionWhereInput;
}

export function isInterruptedClaim(suggestion: {
  status: SuggestionStatus;
  actedAt: Date | null;
}) {
  return (
    suggestion.status === SuggestionStatus.EXECUTING &&
    suggestion.actedAt !== null &&
    suggestion.actedAt < staleClaimBefore()
  );
}

/**
 * Marks the suggestion an actor is running EXECUTED inside the write's own
 * transaction, so a claim left EXECUTING by a crash always means that nothing
 * was written and it is safe to run again. Throws, which rolls the write
 * back, when the claim was taken over or closed meanwhile.
 */
export async function completeClaimedSuggestionTx(
  tx: Prisma.TransactionClient | PrismaClient,
  actor: { userId: string; claimedSuggestionId?: string | null },
) {
  if (!actor.claimedSuggestionId) return;
  const completed = await tx.suggestion.updateMany({
    where: {
      id: actor.claimedSuggestionId,
      userId: actor.userId,
      status: SuggestionStatus.EXECUTING,
    },
    data: { status: SuggestionStatus.EXECUTED, actedAt: new Date() },
  });
  if (completed.count !== 1) {
    throw new ConflictError("This suggestion is no longer being executed.");
  }
}
