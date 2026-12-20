import { ItemType, Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/errors";
import { isLaunchCapabilityEnabled } from "@/lib/product-surfaces";

/**
 * Whether poll items may be created and read. Votes are counted on the
 * server since IMP-104; the switch stays as a kill switch.
 */
export function arePollsEnabled(): boolean {
  return isLaunchCapabilityEnabled("polls");
}

export function requirePollsEnabled(type: string): void {
  if (type !== ItemType.POLL || arePollsEnabled()) return;
  throw new ApiError(
    404,
    "https://memoria.local/errors/feature-disabled",
    "Feature Disabled",
    "Polls are switched off.",
  );
}

/**
 * IMP-167 — the item-type filter every canvas read applies: nothing while
 * polls are on, polls left out while they are switched off. Use it in list,
 * viewport, summary, geometry and search reads so they agree with the
 * collaborative document.
 */
export function visibleItemTypeWhere(): { not: ItemType } | undefined {
  return arePollsEnabled() ? undefined : { not: ItemType.POLL };
}

/** The same rule as a raw SQL predicate (`AND "type" <> 'POLL'` or nothing). */
export function visibleItemTypeSql(): Prisma.Sql {
  return arePollsEnabled()
    ? Prisma.empty
    : Prisma.sql`AND "type" <> 'POLL'::"ItemType"`;
}
