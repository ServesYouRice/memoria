/**
 * Validation schemas for Canvas Items
 * Following ADR-0001: API Versioning & Error Contract
 */

import { z } from "zod";
import { POLL_MAX_CHOICES } from "@/lib/polls/limits";
import { tableContentSchema } from "@/lib/tables/table-content";
import { pdfContentSchema } from "@/lib/pdf/pdf-content";
import { ItemType } from "@/types/canvas";
import { sanitizeUrl } from "@/lib/sanitization";
import {
  type NormalizeNoteOptions,
  normalizeNoteContent,
} from "@/lib/rich-text/note-format";
import {
  MAX_URL_LENGTH,
  MAX_ZINDEX,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_ITEM,
  MAX_VIEWPORT_ITEMS,
  DEFAULT_VIEWPORT_LIMIT,
} from "@/lib/constants";

/**
 * URL validation schema for bookmarks
 * Only allows http/https protocols
 * Max length to prevent abuse
 */
const urlSchema = z
  .string()
  .url({ message: "Invalid URL format" })
  .max(MAX_URL_LENGTH, `URL must be less than ${MAX_URL_LENGTH} characters`)
  .refine(
    (url) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use http:// or https:// protocol" },
  );

/**
 * Note content validation
 * Sanitizes text to prevent XSS attacks
 */
function noteContentSchemaWith(options: NormalizeNoteOptions) {
  return z.unknown().transform((value, ctx) => {
    try {
      return normalizeNoteContent(value, options);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          error instanceof Error ? error.message : "Invalid note content.",
      });
      return z.NEVER;
    }
  });
}

export const noteContentSchema = noteContentSchemaWith({});
/** Stored note content: collaborative editing may leave a note empty (IMP-042). */
const storedNoteContentSchema = noteContentSchemaWith({ allowEmpty: true });

/**
 * Bookmark content validation
 * Phase 2 will add unfurling fields
 * Sanitizes URL to prevent javascript: and data: URIs
 */
/** A remote preview image: http(s) only, anything else is dropped. */
const bookmarkImageSchema = z
  .string()
  .max(MAX_URL_LENGTH)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  })
  .optional()
  .catch(undefined);

/** One earlier title/description/image, kept by the bookmark refresh job. */
const bookmarkHistoryEntrySchema = z.object({
  date: z.string().max(64),
  previous: z
    .object({
      title: z.string().max(500).optional(),
      description: z.string().max(2000).optional(),
      image: bookmarkImageSchema,
    })
    .default({}),
});

/**
 * What the page itself last gave for a field. A field that still holds this
 * value may follow the page; anything else is the person's own words. The
 * browser sends it along with a link's preview, so it is bounded like the
 * fields themselves. It only ever decides whether the refresh job may replace
 * this card's own title, description or picture, which whoever sends it can
 * replace anyway.
 */
const bookmarkFetchedSchema = z.object({
  title: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  image: bookmarkImageSchema,
});

export const MAX_BOOKMARK_HISTORY_ENTRIES = 20;

export const bookmarkContentSchema = z.object({
  url: urlSchema.transform((val) => {
    const sanitized = sanitizeUrl(val);
    if (!sanitized) {
      throw new z.ZodError([
        {
          code: "custom",
          message: "URL contains potentially dangerous content",
          path: ["url"],
        },
      ]);
    }
    return sanitized;
  }),
  title: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  favicon: z.string().max(2048).optional(),
  previewImage: z.string().max(2048).optional(),
  siteName: z.string().max(200).optional(),
  unfurledAt: z.string().optional(),
  /** Two-line "what is this", written by link enrichment (IMP-064). */
  summary: z.string().max(600).optional(),
  /** og:image / twitter:image found by the bookmark refresh job. */
  image: bookmarkImageSchema,
  /** Set wherever page data is saved as it came; see the schema above. */
  fetched: bookmarkFetchedSchema.optional().catch(undefined),
  /** Earlier metadata the bookmark refresh job replaced, newest last. */
  history: z
    .array(bookmarkHistoryEntrySchema)
    .max(MAX_BOOKMARK_HISTORY_ENTRIES)
    .optional(),
});

/**
 * Image content validation
 */
export const imageContentSchema = z.object({
  url: z
    .string()
    .max(2048)
    .refine((value) => {
      if (/^\/api\/v1\/uploads\/c[a-z0-9]{20,}$/i.test(value)) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    }, "Image URL must be an HTTP URL or a private upload URL"),
  filename: z.string().min(1).max(255),
  alt: z.string().max(500).optional(),
  width: z.number().positive().max(10000).optional(),
  height: z.number().positive().max(10000).optional(),
});

/**
 * Drawing path validation
 */
const drawingPathSchema = z.object({
  points: z.array(z.number().finite()).max(2000),
  stroke: z.string().max(50),
  strokeWidth: z.number().positive().max(100),
  opacity: z.number().min(0).max(1).optional(),
  tension: z.number().optional(),
});

/**
 * Drawing content validation
 */
export const drawingContentSchema = z.object({
  paths: z.array(drawingPathSchema).max(500),
});

/**
 * Shape content validation
 */
export const shapeContentSchema = z.object({
  shapeType: z.enum([
    "rectangle",
    "circle",
    "triangle",
    "diamond",
    "star",
    "arrow_shape",
  ]),
  stroke: z.string().max(50).optional(),
  fill: z.string().max(50).optional(),
  strokeWidth: z.number().positive().max(100).optional(),
  radius: z.number().nonnegative().max(10000).optional(),
});

/**
 * Arrow content validation
 */
export const arrowContentSchema = z.object({
  startItemId: z.string().cuid().optional(),
  endItemId: z.string().cuid().optional(),
  startPoint: z
    .object({ x: z.number().finite(), y: z.number().finite() })
    .optional(),
  endPoint: z
    .object({ x: z.number().finite(), y: z.number().finite() })
    .optional(),
  stroke: z.string().max(50).optional(),
  strokeWidth: z.number().positive().max(100).optional(),
  arrowHeadStart: z.enum(["none", "arrow", "circle"]).optional(),
  arrowHeadEnd: z.enum(["none", "arrow", "circle"]).optional(),
  label: z.string().max(500).optional(),
  /** Line pattern; an attached arrow's link takes it (IMP-095). */
  lineStyle: z.enum(["SOLID", "DASHED", "DOTTED"]).optional(),
});

/**
 * Text content validation
 */
export const textContentSchema = z.object({
  text: z.string().max(50000),
  fontSize: z.number().positive().max(500).optional(),
  fontFamily: z.string().max(100).optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  color: z.string().max(50).optional(),
});

/**
 * Frame content validation
 */
export const frameContentSchema = z.object({
  title: z.string().max(200).optional(),
  backgroundColor: z.string().max(50).optional(),
});

/**
 * Embed content validation
 */
export const embedContentSchema = z.object({
  url: z.string().url().max(2048),
  embedType: z.enum(["youtube", "figma", "loom", "generic"]),
  /** Shown on the card as plain text (IMP-114). */
  title: z.string().trim().max(500).optional(),
});

/**
 * Poll content validation (IMP-104): the question and its choices only.
 * Votes are counted on the server (`PollVote`); a `votes` list from an older
 * poll or a changed browser is dropped here, never stored.
 */
export const pollContentSchema = z.object({
  question: z.string().trim().min(1).max(500),
  options: z
    .array(
      z.object({
        id: z.string().min(1).max(50),
        text: z.string().trim().min(1).max(200),
      }),
    )
    .min(2)
    .max(POLL_MAX_CHOICES)
    .refine(
      (options) =>
        new Set(options.map((option) => option.id)).size === options.length,
      "Each choice needs its own id",
    ),
  multipleChoice: z.boolean().optional(),
});

export const MAX_ITEM_CONTENT_BYTES = 256 * 1024; // 256 KB max per item content

export const canvasItemContentSchemas = {
  [ItemType.NOTE]: noteContentSchema,
  [ItemType.BOOKMARK]: bookmarkContentSchema,
  [ItemType.IMAGE]: imageContentSchema,
  [ItemType.DRAWING]: drawingContentSchema,
  [ItemType.SHAPE]: shapeContentSchema,
  [ItemType.ARROW]: arrowContentSchema,
  [ItemType.TEXT]: textContentSchema,
  [ItemType.FRAME]: frameContentSchema,
  [ItemType.EMBED]: embedContentSchema,
  [ItemType.POLL]: pollContentSchema,
  [ItemType.TABLE]: tableContentSchema,
  [ItemType.PDF]: pdfContentSchema,
} as const;

export function parseCanvasItemContent(
  type: string,
  content: unknown,
  options: { allowEmptyNote?: boolean } = {},
) {
  const schema =
    options.allowEmptyNote && type === ItemType.NOTE
      ? storedNoteContentSchema
      : canvasItemContentSchemas[type as ItemType];
  if (!schema) {
    throw new z.ZodError([
      {
        code: "custom",
        message: `Unsupported item type: ${type}`,
        path: ["type"],
      },
    ]);
  }

  const serialized = JSON.stringify(content ?? null);
  if (
    new TextEncoder().encode(serialized).byteLength > MAX_ITEM_CONTENT_BYTES
  ) {
    throw new z.ZodError([
      {
        code: "custom",
        message: `Item content exceeds maximum byte size of ${MAX_ITEM_CONTENT_BYTES} bytes`,
        path: ["content"],
      },
    ]);
  }

  return schema.parse(content);
}

/**
 * Geometry validation
 */
export const geometrySchema = z.object({
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  zIndex: z.number().int().min(0).max(MAX_ZINDEX),
});

/**
 * Create canvas item payload
 */
export const createCanvasItemSchema = z.object({
  canvasId: z.string().cuid(),
  type: z.nativeEnum(ItemType),
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  zIndex: z.number().int().min(0).max(MAX_ZINDEX).default(0),
  content: z.unknown(),
  tags: z
    .array(z.string().min(1).max(MAX_TAG_LENGTH))
    .max(MAX_TAGS_PER_ITEM)
    .default([]),
});

/**
 * Update canvas item payload
 * Following ADR-0009: Optimistic Concurrency Control
 */
export const updateCanvasItemSchema = z
  .object({
    version: z.number().int().positive(), // Required for optimistic locking
    positionX: z.number().finite().optional(),
    positionY: z.number().finite().optional(),
    width: z.number().positive().finite().optional(),
    height: z.number().positive().finite().optional(),
    zIndex: z.number().int().min(0).max(MAX_ZINDEX).optional(),
    content: z.unknown().optional(),
    tags: z
      .array(z.string().min(1).max(MAX_TAG_LENGTH))
      .max(MAX_TAGS_PER_ITEM)
      .optional(),
  })
  .strict();

/**
 * Delete canvas item payload
 */
export const deleteCanvasItemSchema = z
  .object({
    version: z.number().int().positive(), // Required for optimistic locking
  })
  .strict();

/**
 * Query parameters for listing items
 */
export const listCanvasItemsSchema = z.object({
  canvasId: z.string().cuid(),
  type: z.nativeEnum(ItemType).optional(),
  includeDeleted: z.boolean().default(false),
  limit: z
    .number()
    .int()
    .positive()
    .max(MAX_VIEWPORT_ITEMS)
    .default(MAX_VIEWPORT_ITEMS),
  offset: z.number().int().nonnegative().default(0),
  cursor: z.string().optional(),
  tags: z.array(z.string().min(1).max(MAX_TAG_LENGTH)).max(20).optional(),
});

/**
 * Viewport-based pagination schema
 *
 * Viewport Intersection Algorithm:
 * An item is considered "in viewport" if its bounding box intersects with the viewport bounds.
 *
 * Intersection check:
 * (item.positionX + item.width) >= minX  &&  // item right edge >= viewport left
 * item.positionX <= maxX                 &&  // item left edge <= viewport right
 * (item.positionY + item.height) >= minY &&  // item bottom edge >= viewport top
 * item.positionY <= maxY                     // item top edge <= viewport bottom
 *
 * This ensures we only load items that are visible or partially visible in the viewport.
 * For large canvases (10k+ items), this dramatically reduces data transfer and rendering overhead.
 */
export const viewportPaginationSchema = z.object({
  canvasId: z.string().cuid(),
  type: z.nativeEnum(ItemType).optional(),
  includeDeleted: z.boolean().default(false),
  // Viewport bounds (required for viewport filtering)
  minX: z.number().finite().optional(),
  maxX: z.number().finite().optional(),
  minY: z.number().finite().optional(),
  maxY: z.number().finite().optional(),
  // Pagination parameters
  limit: z
    .number()
    .int()
    .positive()
    .max(MAX_VIEWPORT_ITEMS)
    .default(DEFAULT_VIEWPORT_LIMIT),
  offset: z.number().int().nonnegative().default(0),
  cursor: z.string().optional(),
  tags: z.array(z.string().min(1).max(MAX_TAG_LENGTH)).max(20).optional(),
});

/**
 * Type inference
 */
export type CreateCanvasItemInput = z.infer<typeof createCanvasItemSchema>;
export type UpdateCanvasItemInput = z.infer<typeof updateCanvasItemSchema>;
export type DeleteCanvasItemInput = z.infer<typeof deleteCanvasItemSchema>;
export type ListCanvasItemsInput = z.infer<typeof listCanvasItemsSchema>;
export type ViewportPaginationInput = z.infer<typeof viewportPaginationSchema>;
