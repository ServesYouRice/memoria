import {
  ItemType,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { z } from "zod";
import type { OutboxHandler } from "@/lib/outbox/types";
import { safeFetch } from "@/lib/utils/ssrf-protection";
import {
  extractMetadata,
  validateMetadata,
} from "@/lib/utils/metadata-extractor";
import { recordCanvasItemEvent } from "@/lib/collaboration/committed-events";
import { invalidateCanvasCache } from "@/lib/cache/canvas-cache";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import {
  MAX_BOOKMARK_HISTORY_ENTRIES,
  parseCanvasItemContent,
} from "@/lib/validation/canvas-item";
import { createLogger } from "@/lib/logger";

const log = createLogger("bookmark-refresh");
const payloadSchema = z.object({ itemId: z.string().cuid() }).strict();

const REFRESHED_FIELDS = ["title", "description", "image"] as const;
type FetchedMetadata = Partial<
  Record<(typeof REFRESHED_FIELDS)[number], string>
>;

interface BookmarkContent {
  url?: string;
  title?: string;
  description?: string;
  image?: string;
  fetched?: FetchedMetadata;
  history?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/**
 * The content after a refresh. A field follows the page only while it is empty
 * or still holds what the page last gave (`fetched`). Anything else, including
 * every value on a card saved before that was remembered, may be the person's
 * own words and stays.
 */
function refreshedContent(
  content: BookmarkContent,
  metadata: FetchedMetadata,
): BookmarkContent {
  const next: BookmarkContent = { ...content };
  const fetched: FetchedMetadata = { ...content.fetched };
  for (const field of REFRESHED_FIELDS) {
    const value = metadata[field];
    const current = content[field];
    const followsPage =
      !current ||
      current === content.fetched?.[field] ||
      // A link saved without a title may show its address instead.
      (field === "title" && current === content.url);
    if (!value || !followsPage) continue;
    next[field] = value;
    fetched[field] = value;
  }
  return Object.keys(fetched).length > 0 ? { ...next, fetched } : next;
}

/**
 * Mark a refresh attempt without touching content, version or events. Failed
 * and URL-less attempts are stamped too, so a permanently failing bookmark
 * moves to the back of the cron's oldest-first batch instead of taking it
 * every run. A concurrent edit (version moved on) leaves the row for a later
 * run.
 */
function stampRefreshAttempt(
  prisma: PrismaClient,
  item: { id: string; canvasId: string; version: number },
) {
  return prisma.$transaction(async (tx) => {
    await lockCanvasForMutation(tx, item.canvasId);
    await tx.$executeRaw`
      UPDATE "CanvasItem" SET "bookmarkRefreshedAt" = NOW()
      WHERE "id" = ${item.id} AND "version" = ${item.version} AND "deletedAt" IS NULL
    `;
  });
}

export function createBookmarkRefreshHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    if (process.env.FEATURE_BOOKMARK_UNFURLING === "false") {
      return;
    }
    const { itemId } = payloadSchema.parse(job.payload);
    const item = await prisma.canvasItem.findFirst({
      where: { id: itemId, type: ItemType.BOOKMARK, deletedAt: null },
    });
    if (!item) return;
    const content = item.content as BookmarkContent;
    if (!content.url) {
      await stampRefreshAttempt(prisma, item);
      return;
    }
    let fetched: Awaited<ReturnType<typeof safeFetch>>;
    try {
      fetched = await safeFetch(content.url, {
        timeout: 5000,
        signal: context?.signal,
      });
    } catch (error) {
      await stampRefreshAttempt(prisma, item);
      throw error;
    }
    if (!fetched.ok || !fetched.data) {
      // Still thrown so the outbox retries and counts the failure.
      await stampRefreshAttempt(prisma, item);
      throw new Error("Bookmark metadata fetch failed");
    }
    const metadata = validateMetadata(
      extractMetadata(fetched.data, content.url),
    );
    const next = refreshedContent(content, metadata);
    const isUnchanged = (value: BookmarkContent) =>
      REFRESHED_FIELDS.every((field) => value[field] === content[field]);
    const stampRefreshed = () => stampRefreshAttempt(prisma, item);
    if (isUnchanged(next)) {
      await stampRefreshed();
      return;
    }
    const history = [
      ...(Array.isArray(content.history) ? content.history : []),
    ];
    history.push({
      date: new Date().toISOString(),
      previous: {
        title: content.title,
        description: content.description,
        image: content.image,
      },
    });
    // Remote page metadata goes through the canonical bookmark schema like
    // every other content writer: unsafe image schemes are dropped and
    // oversized values are refused.
    let parsedContent: ReturnType<typeof parseCanvasItemContent>;
    try {
      parsedContent = parseCanvasItemContent(ItemType.BOOKMARK, {
        ...next,
        history: history.slice(-MAX_BOOKMARK_HISTORY_ENTRIES),
      });
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      log.warn(
        { itemId: item.id, issues: error.issues.length },
        "Refreshed bookmark metadata failed validation; content not written",
      );
      await stampRefreshed();
      return;
    }
    // The only new value was one the schema dropped (an unsafe image).
    if (isUnchanged(parsedContent as BookmarkContent)) {
      await stampRefreshed();
      return;
    }
    await prisma.$transaction(async (tx) => {
      await lockCanvasForMutation(tx, item.canvasId);
      const update = await tx.canvasItem.updateMany({
        where: { id: item.id, version: item.version, deletedAt: null },
        data: {
          content: parsedContent as Prisma.InputJsonValue,
          bookmarkRefreshedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (update.count !== 1) return;
      await recordCanvasItemEvent(tx, {
        canvasId: item.canvasId,
        actorId: item.updatedById || item.createdById,
        itemId: item.id,
        version: item.version + 1,
        operation: "updated",
        background: true,
      });
    });
    await invalidateCanvasCache(item.canvasId);
  };
}
