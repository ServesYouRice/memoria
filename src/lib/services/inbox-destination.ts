/**
 * IMP-162 — the default capture destination ("Inbox") has a stable identity.
 *
 * Captures without an explicit canvas (share target, extension, clip
 * batches, agents and integrations) used to pick the oldest live canvas
 * named "Inbox". The name can change, appear twice or belong to a shared
 * canvas. The person's Inbox is now recorded as `User.inboxCanvasId`:
 *
 * - a recorded Inbox is found by id, so renaming it changes nothing;
 * - an account without one adopts its oldest private canvas named "Inbox"
 *   (never a shared one), or gets a new private Inbox when asked to create;
 * - default captures never land on an Inbox that others can see: once it is
 *   shared (people, a public link, a live embed or a pending invitation) the
 *   capture is refused and the person picks a canvas on purpose.
 *
 * @module lib/services/inbox-destination
 */
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ConflictError } from "@/lib/errors";
import { assertCanvasCapacity } from "@/lib/policy/capacity";

export const INBOX_NAME = "Inbox";

type Db = Prisma.TransactionClient | PrismaClient;

export type CanvasAudience = "private" | "shared";

export interface InboxCanvas {
  id: string;
  name: string;
  audience: CanvasAudience;
}

export const SHARED_INBOX_MESSAGE =
  "Your Inbox is shared with other people, so nothing is saved there automatically. Pick a canvas to save to.";

/** The columns `audienceOf` needs. */
export function audienceSelect(now = new Date()) {
  return {
    isPublic: true,
    shareToken: true,
    _count: {
      select: {
        shares: true,
        embeds: { where: { revokedAt: null, expiresAt: { gt: now } } },
        shareInvitations: {
          where: { respondedAt: null, expiresAt: { gt: now } },
        },
      },
    },
  } satisfies Prisma.CanvasSelect;
}

export function audienceOf(
  canvas: Prisma.CanvasGetPayload<{
    select: ReturnType<typeof audienceSelect>;
  }>,
): CanvasAudience {
  const counts = canvas._count;
  return canvas.isPublic ||
    canvas.shareToken ||
    counts.shares > 0 ||
    counts.embeds > 0 ||
    counts.shareInvitations > 0
    ? "shared"
    : "private";
}

/** Whether anyone but the owner can see the canvas now or soon. */
export async function canvasAudience(
  db: Db,
  canvasId: string,
  now = new Date(),
): Promise<CanvasAudience> {
  const canvas = await db.canvas.findUnique({
    where: { id: canvasId },
    select: audienceSelect(now),
  });
  return canvas ? audienceOf(canvas) : "private";
}

function sharedInboxError(canvasId: string) {
  return new ConflictError(SHARED_INBOX_MESSAGE, {
    code: "INBOX_SHARED",
    canvasId,
  });
}

async function liveOwnedCanvas(db: Db, userId: string, canvasId: string) {
  return db.canvas.findFirst({
    where: { id: canvasId, userId, deletedAt: null, isTemplate: false },
    select: { id: true, name: true },
  });
}

/**
 * Records `canvasId` as the person's Inbox unless another request recorded
 * a live one first; returns the id that is recorded afterwards.
 */
async function recordInbox(
  db: Db,
  userId: string,
  previous: string | null,
  canvasId: string,
) {
  const updated = await db.user.updateMany({
    where: { id: userId, inboxCanvasId: previous },
    data: { inboxCanvasId: canvasId },
  });
  if (updated.count === 1) return canvasId;
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { inboxCanvasId: true },
  });
  return user?.inboxCanvasId ?? canvasId;
}

/**
 * The person's Inbox with its audience, or null when they have none and
 * `create` is false. Pass a transaction when `create` is true: creating
 * takes the per-user canvas lock, so simultaneous saves share one Inbox.
 */
export async function findInbox(
  db: Db,
  userId: string,
  options: { create?: boolean } = {},
): Promise<InboxCanvas | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { inboxCanvasId: true },
  });
  const recordedId = user?.inboxCanvasId ?? null;
  if (recordedId) {
    const recorded = await liveOwnedCanvas(db, userId, recordedId);
    if (recorded)
      return {
        ...recorded,
        audience: await canvasAudience(db, recorded.id),
      };
  }

  // No recorded Inbox (an account from before IMP-162), or it is in Trash:
  // adopt the oldest private canvas named Inbox. A shared one is never
  // chosen silently.
  const adopt = async () => {
    const named = await db.canvas.findMany({
      where: {
        userId,
        name: INBOX_NAME,
        deletedAt: null,
        isTemplate: false,
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true },
      take: 20,
    });
    for (const candidate of named) {
      if ((await canvasAudience(db, candidate.id)) === "private") {
        const id = await recordInbox(db, userId, recordedId, candidate.id);
        const live = await liveOwnedCanvas(db, userId, id);
        if (live) return { ...live, audience: await canvasAudience(db, id) };
      }
    }
    // Only shared canvases carry the name: report the oldest as shared
    // (not recorded), so captures ask for a choice instead of creating a
    // second canvas called Inbox.
    return named[0] ? { ...named[0], audience: "shared" as const } : null;
  };
  const adopted = await adopt();
  if (adopted || !options.create) return adopted;

  // The capacity check takes the per-user canvas lock, so a concurrent save
  // that created the Inbox meanwhile is visible on the second look.
  await assertCanvasCapacity(db, userId);
  const raced = await findInbox(db, userId, { create: false });
  if (raced) return raced;
  const created = await db.canvas.create({
    data: { userId, name: INBOX_NAME },
    select: { id: true, name: true },
  });
  await recordInbox(db, userId, recordedId, created.id);
  return { ...created, audience: "private" };
}

/**
 * The Inbox a capture without an explicit canvas may use: private, or a
 * 409 asking the person to pick a canvas.
 */
export async function privateInboxForCapture(
  db: Db,
  userId: string,
  options: { create?: boolean } = {},
): Promise<{ id: string; name: string } | null> {
  const inbox = await findInbox(db, userId, options);
  if (!inbox) return null;
  if (inbox.audience !== "private") throw sharedInboxError(inbox.id);
  return { id: inbox.id, name: inbox.name };
}

/**
 * Second look at the audience, for a default capture that already holds the
 * canvas lock (`lockCanvasForMutation`). Every way to share a canvas changes
 * its row or adds a row that refers to it, and so waits for that lock:
 * sharing that finished before it is seen here, later sharing comes after
 * the save.
 */
export async function assertLockedInboxPrivate(
  tx: Prisma.TransactionClient,
  canvasId: string,
) {
  if ((await canvasAudience(tx, canvasId)) !== "private")
    throw sharedInboxError(canvasId);
}
