/**
 * The words a person can read on a card, for an ILIKE match in raw SQL.
 *
 * Matching the whole `content` JSON as text finds the storage format instead:
 * every note holds the word "paragraph", and a quotation mark is stored as
 * `\"`. Server only.
 */

import { Prisma } from "@/generated/prisma/client";

/** An ILIKE pattern that finds `query` literally; use with ESCAPE '\'. */
export function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

/**
 * A note's words without its HTML (`text` is the rendered note); for other
 * types, and notes saved before `plainText` existed, `text` itself.
 */
export function itemBodyTextSql(alias: string): Prisma.Sql {
  const content = Prisma.raw(`${alias}."content"`);
  return Prisma.sql`COALESCE(${content}->>'plainText', ${content}->>'text')`;
}

/**
 * Every text field shown on a card of any type, one per line so that a match
 * never spans two fields. Missing fields are skipped.
 */
export function itemTextSql(alias: string): Prisma.Sql {
  const content = Prisma.raw(`${alias}."content"`);
  return Prisma.sql`concat_ws(E'\n',
    ${itemBodyTextSql(alias)}, ${content}->>'title',
    ${content}->>'description', ${content}->>'summary',
    ${content}->>'url', ${content}->>'siteName', ${content}->>'filename',
    ${content}->>'alt', ${content}->>'label', ${content}->>'question',
    (
      SELECT string_agg(choice->>'text', E'\n')
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(${content}->'options') = 'array'
          THEN ${content}->'options' ELSE '[]'::jsonb END
      ) AS choice
    ))`;
}
