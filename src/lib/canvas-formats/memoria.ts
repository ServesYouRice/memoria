/**
 * Memoria's own JSON backup (`exportToJSON`), IMP-159. Version 1 holds the
 * canvas items with their geometry, content and tags, arrow links between
 * them, and poll results.
 *
 * File → Memoria: items keep their geometry, content and tags; arrows are
 * re-linked to the new items. Uploaded files (images, PDFs) are not in the
 * file, and vote counts belong to the people who voted, so both are listed as
 * left out. Every item passes the same checks as one made by hand.
 */

import { z } from "zod";
import { ItemType } from "@/types/canvas";
import { MAX_TAG_LENGTH } from "@/lib/constants";
import {
  MAX_FILE_ELEMENTS,
  bump,
  cleanText,
  coordinate,
  size,
  type ImportPlan,
  type PlannedItem,
} from "./types";

/** The backup version this build writes and reads. */
export const MEMORIA_EXPORT_VERSION = 1;

/** Kinds a backup cannot bring back: their files are not in it. */
const FILE_KINDS: Partial<Record<ItemType, string>> = {
  [ItemType.IMAGE]: "images",
  [ItemType.PDF]: "PDFs",
};

/** True for something shaped like `exportToJSON` output, of any version. */
export function looksLikeMemoriaExport(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.version === "number" &&
    typeof record.exportedAt === "string" &&
    Array.isArray(record.items)
  );
}

export class UnsupportedMemoriaVersionError extends Error {}

const itemSchema = z.object({
  id: z.string().min(1).max(128),
  type: z.nativeEnum(ItemType),
  positionX: z.number(),
  positionY: z.number(),
  width: z.number(),
  height: z.number(),
  zIndex: z.number().optional(),
  content: z.record(z.string(), z.unknown()),
  tags: z.array(z.string()).optional(),
});

const exportSchema = z.object({
  version: z.literal(MEMORIA_EXPORT_VERSION),
  items: z.array(itemSchema).max(MAX_FILE_ELEMENTS),
  polls: z
    .array(z.object({ itemId: z.string(), voters: z.number().optional() }))
    .optional(),
});

function cleanTags(tags: readonly string[] | undefined) {
  const kept = new Set<string>();
  for (const tag of tags ?? []) {
    const clean = cleanText(tag, MAX_TAG_LENGTH).trim();
    if (clean) kept.add(clean);
    if (kept.size >= 20) break;
  }
  return [...kept];
}

/**
 * The plan for a version 1 backup.
 *
 * @throws UnsupportedMemoriaVersionError for another version.
 */
export function planMemoriaExport(value: unknown): ImportPlan {
  const version = (value as { version?: unknown }).version;
  if (version !== MEMORIA_EXPORT_VERSION) {
    throw new UnsupportedMemoriaVersionError();
  }
  const file = exportSchema.parse(value);
  const voted = new Set(
    (file.polls ?? [])
      .filter((poll) => (poll.voters ?? 0) > 0)
      .map((poll) => poll.itemId),
  );
  const leftOut: Record<string, number> = {};
  const brought: Record<string, number> = {};
  const ordered = [...file.items].sort(
    (a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0),
  );
  const items: PlannedItem[] = [];
  for (const entry of ordered) {
    const fileKind = FILE_KINDS[entry.type];
    if (fileKind) {
      bump(leftOut, fileKind);
      continue;
    }
    if (entry.type === ItemType.POLL && voted.has(entry.id))
      bump(leftOut, "poll votes");
    let content: Record<string, unknown> = entry.content;
    const planned: PlannedItem = {
      key: entry.id,
      type: entry.type,
      positionX: coordinate(entry.positionX),
      positionY: coordinate(entry.positionY),
      width: size(entry.width, 200),
      height: size(entry.height, 100),
      content,
      tags: cleanTags(entry.tags),
    };
    if (entry.type === ItemType.ARROW) {
      // Links are re-made between the new items by `resolvePlan`.
      const { startItemId, endItemId, ...rest } = content;
      content = rest;
      planned.content = content;
      if (typeof startItemId === "string") planned.startKey = startItemId;
      if (typeof endItemId === "string") planned.endKey = endItemId;
    }
    items.push(planned);
    bump(brought, "items");
  }
  return { items, brought, leftOut };
}
