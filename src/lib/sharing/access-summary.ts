/**
 * Who can see a canvas, as counts: enough for a card or the canvas header,
 * without naming anyone. Only the owner gets it.
 *
 * @module lib/sharing/access-summary
 */

import { z } from "zod";

export const canvasAccessSummarySchema = z
  .object({
    /** People who accepted an invitation. */
    people: z.number().int().nonnegative(),
    /** Invitations that can still be accepted. */
    invited: z.number().int().nonnegative(),
    /** Embeds that still show the canvas on another site. */
    embeds: z.number().int().nonnegative(),
  })
  .strict();

export type CanvasAccessSummary = z.infer<typeof canvasAccessSummarySchema>;

/** The Prisma `_count` select behind the summary. */
export function canvasAccessCounts(now = new Date()) {
  return {
    select: {
      shares: true,
      shareInvitations: {
        where: { respondedAt: null, expiresAt: { gt: now } },
      },
      embeds: { where: { revokedAt: null, expiresAt: { gt: now } } },
    },
  } as const;
}

export function toCanvasAccessSummary(counts: {
  shares: number;
  shareInvitations: number;
  embeds: number;
}): CanvasAccessSummary {
  return {
    people: counts.shares,
    invited: counts.shareInvitations,
    embeds: counts.embeds,
  };
}

export type CanvasAccessState = {
  kind: "public" | "embedded" | "shared" | "invited" | "private";
  label: string;
  description: string;
};

/** What to show, widest access first. "Private" stands alone. */
export function canvasAccessStates(
  isPublic: boolean,
  access: CanvasAccessSummary,
): CanvasAccessState[] {
  const states: CanvasAccessState[] = [];
  if (isPublic)
    states.push({
      kind: "public",
      label: "Public link",
      description: "Anyone with the link can view this canvas",
    });
  if (access.embeds > 0)
    states.push({
      kind: "embedded",
      label: "Embedded",
      description: "Visitors of another site can view this canvas",
    });
  if (access.people > 0)
    states.push({
      kind: "shared",
      label: `Shared with ${access.people}`,
      description: `${access.people} ${access.people === 1 ? "person" : "people"} you invited can open this canvas`,
    });
  if (access.invited > 0)
    states.push({
      kind: "invited",
      label: `${access.invited} invited`,
      description: `${access.invited} ${access.invited === 1 ? "invitation is" : "invitations are"} not answered yet`,
    });
  return states.length > 0
    ? states
    : [
        {
          kind: "private",
          label: "Private",
          description: "Only you can open this canvas",
        },
      ];
}
