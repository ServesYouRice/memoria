import { OutboxDeferError } from "@/lib/outbox/types";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How long a job about an item on a canvas in Trash waits to look again. */
export const TRASHED_CANVAS_RETRY_MS = 60 * 60 * 1000;

/**
 * IMP-132: background work for an item on a canvas in Trash (reading a PDF,
 * a video's captions or a page) waits, without using an attempt, instead of
 * reading files or the web for something the person deleted. A restore lets
 * the next try run, so nothing is lost; once the canvas is purged the item
 * is gone and the job finds nothing to do.
 */
export function deferWhileCanvasInTrash(canvas: {
  deletedAt?: Date | null;
}): void {
  if (!canvas.deletedAt) return;
  throw new OutboxDeferError(
    new Date(Date.now() + TRASHED_CANVAS_RETRY_MS),
    "The canvas is in Trash",
  );
}

/**
 * The same for a card that is itself in Trash: a job that ended here would
 * hold its key, so a card brought back (often seconds later, by an undo)
 * would never be read. The wait is as long as the card has been in Trash, at
 * least a minute and at most an hour, so the work follows soon after a
 * restore. Only archived cards outlive the Trash period; they are looked at
 * once a day. A purged card is gone, and its job finds nothing to do.
 */
export function deferWhileItemInTrash(
  item: { deletedAt?: Date | null },
  now = Date.now(),
): void {
  if (!item.deletedAt) return;
  const age = now - item.deletedAt.getTime();
  const wait =
    age > LAUNCH_LIMITS.trashRetentionDays * DAY_MS
      ? DAY_MS
      : Math.min(Math.max(age, MINUTE_MS), TRASHED_CANVAS_RETRY_MS);
  throw new OutboxDeferError(new Date(now + wait), "The card is in Trash");
}
