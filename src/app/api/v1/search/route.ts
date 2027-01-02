/**
 * Global Search API
 * Search across all user's canvases and items
 *
 * Uses PostgreSQL Full-Text Search for fast, ranked results.
 * Falls back to ILIKE if searchVector column is not available.
 */

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";

import { stripHtmlTags } from "@/lib/utils/html";
import { logger } from "@/lib/logger";
import { parsePagination } from "@/lib/api/pagination";
import { BadRequestError } from "@/lib/errors";
import { withAuth } from "@/lib/api/route-handler";
import { pageCopyExcerpts } from "@/lib/services/page-copy";
import { transcriptExcerpts } from "@/lib/video/video-items";
import { containsPattern, itemBodyTextSql } from "@/lib/canvas/item-text-sql";
import { loadItemLinks, type ItemLinkSummary } from "@/lib/canvas/arrow-links";

const SEARCH_LINKS_PER_ITEM = 5;

interface SearchResult {
  itemId: string;
  canvasId: string;
  canvasName: string;
  itemType: string;
  content: unknown;
  tags: string[];
  snippet: string;
  /** Items joined to this one by an arrow (IMP-095). */
  links: ItemLinkSummary[];
  createdAt: string;
  updatedAt: string;
}

let ftsAvailable: boolean | null = null;

async function hasSearchVectorColumn(): Promise<boolean> {
  if (ftsAvailable !== null) return ftsAvailable;

  try {
    const result = await prisma.$queryRaw<[{ exists: boolean }]>`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'CanvasItem'
          AND column_name = 'searchVector'
      ) AS "exists"
    `;

    ftsAvailable = Boolean(result[0]?.exists);
  } catch (error) {
    logger.warn(
      { error },
      "Failed to detect searchVector column, falling back to ILIKE search",
    );
    return false;
  }

  return ftsAvailable;
}

/**
 * Search across all canvases and items
 * GET /api/v1/search?q=query&tags=tag1,tag2&canvasId=id
 */
export const GET = withAuth(async (request, session) => {
  const { searchParams } = new URL(request.url);
  const rawQuery = searchParams.get("q");
  const tagsParam = searchParams.get("tags");
  const canvasIdFilter = searchParams.get("canvasId");
  const { limit, offset } = parsePagination(searchParams);

  if (!rawQuery || rawQuery.trim().length < 2) {
    throw new BadRequestError("Search query must be at least 2 characters");
  }

  const query = rawQuery.trim();
  if (query.length > 200) {
    throw new BadRequestError("Search query must be at most 200 characters");
  }
  const tags = tagsParam
    ? tagsParam
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  if (tags.length > 10 || tags.some((tag) => tag.length > 50)) {
    throw new BadRequestError(
      "Search supports at most 10 tags of 50 characters each",
    );
  }
  const userId = session.user.id;

  logger.info(
    { userId, queryLength: query.length, tagCount: tags.length },
    "Executing search",
  );

  /**
   * Full-Text Search using PostgreSQL tsvector
   * Falls back to ILIKE if searchVector column is not available
   *
   * The searchVector column is a generated column created by:
   * prisma/fts-migration.sql
   */

  // A canvas in Trash (IMP-132) is searched by nobody.
  const accessFilter = Prisma.sql`
    c."deletedAt" IS NULL AND (
      c."userId" = ${userId}
      OR EXISTS (
        SELECT 1 FROM "CanvasShare" s
        WHERE s."canvasId" = c."id"
          AND s."recipientId" = ${userId}
      )
    )
  `;
  const canvasFilter = canvasIdFilter
    ? Prisma.sql`AND i."canvasId" = ${canvasIdFilter}`
    : Prisma.empty;
  const tagsFilter =
    tags.length > 0
      ? Prisma.sql`AND i."tags" @> ${tags}::text[]`
      : Prisma.empty;

  const useFts = await hasSearchVectorColumn();

  const searchTerm = containsPattern(query);
  const tsQuery = Prisma.sql`plainto_tsquery('english', ${query})`;

  // Use FTS with plainto_tsquery for proper word stemming and ranking
  // This is much faster than ILIKE and provides relevance ranking
  // FTS filter - uses the generated searchVector column when available
  // A saved link also matches words that appear only in its saved page
  // text (IMP-094), a PDF card words only inside its file (IMP-113), and a
  // video card words found only in its transcript (IMP-114). Both tables
  // always have their own indexed search vector.
  const pageCopyMatch = Prisma.sql`
    OR EXISTS (
      SELECT 1 FROM "ItemPageCopy" p
      WHERE p."itemId" = i."id" AND p."searchVector" @@ ${tsQuery}
    )
    OR (
      i."type" = 'PDF'::"ItemType"
      AND i."content"->>'filename' ILIKE ${searchTerm} ESCAPE '\\'
    )
    OR EXISTS (
      SELECT 1 FROM "ItemTranscript" t
      WHERE t."itemId" = i."id" AND t."searchVector" @@ ${tsQuery}
    )
  `;
  const searchFilter = useFts
    ? Prisma.sql`
        AND (
          i."searchVector" @@ ${tsQuery}
          OR ${itemBodyTextSql("i")} ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'title' ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'description' ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'url' ILIKE ${searchTerm} ESCAPE '\\'
          ${pageCopyMatch}
        )
      `
    : Prisma.sql`
        AND (
          ${itemBodyTextSql("i")} ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'title' ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'description' ILIKE ${searchTerm} ESCAPE '\\'
          OR i."content"->>'url' ILIKE ${searchTerm} ESCAPE '\\'
          ${pageCopyMatch}
        )
      `;

  const rankSelect = useFts
    ? Prisma.sql`, ts_rank(COALESCE(i."searchVector", ''::tsvector), ${tsQuery}) as rank`
    : Prisma.sql`, 0 as rank`;

  // The id settles ties: without it, cards of one import (same rank, same
  // time) may come back in another order for each page, so a page repeats
  // some and never shows others.
  const orderBy = useFts
    ? Prisma.sql`ORDER BY rank DESC, i."updatedAt" DESC, i."id" ASC`
    : Prisma.sql`ORDER BY i."updatedAt" DESC, i."id" ASC`;

  // Count and both facets come from one statement that evaluates the
  // access and match predicate once (the leading-wildcard ILIKE paths have no
  // index, so each evaluation scans every candidate row). The page query
  // below is the only other evaluation.
  const [summary] = await prisma.$queryRaw<
    [
      {
        count: number;
        types: Array<{ value: string; count: number }>;
        tags: Array<{ value: string; count: number }>;
      },
    ]
  >`
      WITH matched AS MATERIALIZED (
        SELECT i."type", i."tags"
        FROM "CanvasItem" i
        JOIN "Canvas" c ON i."canvasId" = c."id"
        WHERE
          ${accessFilter}
          AND i."deletedAt" IS NULL
          ${canvasFilter}
          ${tagsFilter}
          ${searchFilter}
      )
      SELECT
        (SELECT COUNT(*)::int FROM matched) AS count,
        COALESCE((
          SELECT json_agg(
            json_build_object('value', t.value, 'count', t.count)
            ORDER BY t.count DESC, t.value
          )
          FROM (
            SELECT m."type"::text AS value, COUNT(*)::int AS count
            FROM matched m
            GROUP BY m."type"
          ) t
        ), '[]'::json) AS types,
        COALESCE((
          SELECT json_agg(
            json_build_object('value', t.value, 'count', t.count)
            ORDER BY t.count DESC, t.value
          )
          FROM (
            SELECT tag AS value, COUNT(*)::int AS count
            FROM matched m, LATERAL unnest(m."tags") AS tag
            GROUP BY tag
            ORDER BY count DESC, value
            LIMIT 100
          ) t
        ), '[]'::json) AS tags
    `;

  const total = Number(summary?.count || 0);
  const typeFacetRows = summary?.types ?? [];
  const tagFacetRows = summary?.tags ?? [];

  // Main query with relevance ranking
  // ts_rank orders results by relevance to the query
  const items = await prisma.$queryRaw<any[]>`
      SELECT 
        i."id", 
        i."canvasId", 
        i."type", 
        i."content", 
        i."tags", 
        i."createdAt", 
        i."updatedAt",
        c."name" as "canvasName"
        ${rankSelect}
      FROM "CanvasItem" i
      JOIN "Canvas" c ON i."canvasId" = c."id"
      WHERE 
        ${accessFilter}
        AND i."deletedAt" IS NULL
        ${canvasFilter}
        ${tagsFilter}
        ${searchFilter}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset};
    `;

  const linkIds = items
    .filter((item) => item.type === "BOOKMARK" || item.type === "EMBED")
    .map((item) => item.id);
  const pageExcerpts = await pageCopyExcerpts(
    prisma,
    [
      ...linkIds,
      ...items.filter((item) => item.type === "PDF").map((item) => item.id),
    ],
    [query],
  );
  const videoExcerpts = await transcriptExcerpts(prisma, linkIds, [query]);

  const links = await loadItemLinks(
    prisma,
    items.map((item) => item.id),
    SEARCH_LINKS_PER_ITEM,
  );

  // Create results with snippets
  const queryLower = query.toLowerCase();
  const results: SearchResult[] = items.map((item) => {
    const content = item.content as Record<string, unknown>;
    let snippet = "";

    if (item.type === "NOTE") {
      const plainText =
        typeof content.plainText === "string"
          ? content.plainText
          : stripHtmlTags((content.text as string) || "");
      const index = plainText.toLowerCase().indexOf(queryLower);
      if (index !== -1) {
        const start = Math.max(0, index - 50);
        const end = Math.min(plainText.length, index + queryLower.length + 50);
        snippet =
          (start > 0 ? "..." : "") +
          plainText.substring(start, end) +
          (end < plainText.length ? "..." : "");
      } else {
        snippet = plainText.substring(0, 100) + "...";
      }
    } else if (item.type === "BOOKMARK" || item.type === "EMBED") {
      const label = (content.title as string) || (content.url as string) || "";
      const excerpt = pageExcerpts.get(item.id) ?? videoExcerpts.get(item.id);
      // When only the saved page text or a video's transcript matched, show
      // where (IMP-094, IMP-114). The excerpt is untrusted text; the client
      // renders it as plain text.
      snippet =
        excerpt && !label.toLowerCase().includes(queryLower)
          ? `${label} — …${excerpt}…`
          : label;
    } else if (item.type === "PDF") {
      const label = (content.filename as string) || "PDF";
      const excerpt = pageExcerpts.get(item.id);
      // Words found only inside the file (IMP-113): untrusted file text,
      // rendered by the client as plain text.
      snippet =
        excerpt && !label.toLowerCase().includes(queryLower)
          ? `${label} — …${excerpt}…`
          : label;
    } else if (item.type === "IMAGE") {
      snippet =
        (content.alt as string) || (content.filename as string) || "Image";
    } else {
      snippet =
        ([content.title, content.text, content.description, content.url].find(
          (value) => typeof value === "string",
        ) as string | undefined) || item.type;
    }

    return {
      itemId: item.id,
      canvasId: item.canvasId,
      canvasName: item.canvasName,
      itemType: item.type,
      content: item.content,
      tags: item.tags || [],
      snippet,
      links: links.get(item.id) ?? [],
      createdAt: new Date(item.createdAt).toISOString(),
      updatedAt: new Date(item.updatedAt).toISOString(),
    };
  });

  return NextResponse.json({
    query,
    tags,
    totalResults: total,
    results,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + results.length < total,
    },
    facets: {
      types: typeFacetRows.map((row) => ({
        value: row.value,
        count: Number(row.count),
      })),
      tags: tagFacetRows.map((row) => ({
        value: row.value,
        count: Number(row.count),
      })),
    },
  });
});
