import {
  SuggestionKind,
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
 * The claim a run holds: its suggestion and the moment it was taken, which is
 * the row's `actedAt`. That moment tells it from a later run's claim.
 */
export interface SuggestionClaim {
  userId: string;
  suggestionId: string;
  claimedAt: Date | null;
}

/** Matches a suggestion only while this very claim holds it. */
export function heldClaimWhere(claim: SuggestionClaim) {
  return {
    id: claim.suggestionId,
    userId: claim.userId,
    status: SuggestionStatus.EXECUTING,
    actedAt: claim.claimedAt,
  } satisfies Prisma.SuggestionWhereInput;
}

const CLAIM_KEY = "executionClaim";

function payloadObject(payload: unknown): Record<string, unknown> | null {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

/**
 * The payload with the claim's own time in it. It says that this run marks
 * the suggestion EXECUTED in its write's transaction. A release that does not
 * leaves no mark, or an older one that no longer equals `actedAt`.
 */
export function payloadWithClaim(payload: unknown, claimedAt: Date) {
  const object = payloadObject(payload);
  if (!object) return undefined;
  return {
    ...object,
    [CLAIM_KEY]: claimedAt.toISOString(),
  } as Prisma.InputJsonObject;
}

/**
 * Whether an interrupted run may already have done its work: a webhook may
 * have arrived, and a claim without its own mark may have been written by a
 * release that marked the suggestion only after the write had committed.
 */
export function interruptedRunMayHaveFinished(suggestion: {
  kind: SuggestionKind;
  payload: unknown;
  actedAt: Date | null;
}) {
  return (
    suggestion.kind === SuggestionKind.EXTERNAL_ACTION ||
    !suggestion.actedAt ||
    payloadObject(suggestion.payload)?.[CLAIM_KEY] !==
      suggestion.actedAt.toISOString()
  );
}

/**
 * Renews a claim just before an effect that cannot be rolled back; `claim`
 * then holds the new moment, so the run can still finish under it. Throws
 * when the claim was approved again, taken over or closed meanwhile.
 */
export async function renewSuggestionClaim(
  client: Prisma.TransactionClient | PrismaClient,
  claim: SuggestionClaim,
) {
  const renewedAt = new Date();
  const renewed = await client.suggestion.updateMany({
    where: heldClaimWhere(claim),
    data: { actedAt: renewedAt },
  });
  if (renewed.count !== 1) {
    throw new ConflictError("This suggestion is no longer being executed.");
  }
  claim.claimedAt = renewedAt;
}

/**
 * Marks the suggestion an actor is running EXECUTED inside the write's own
 * transaction, so a marked claim left EXECUTING by a crash means that nothing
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
