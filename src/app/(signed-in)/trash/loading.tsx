import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { ListSkeleton } from "@/components/layout/ListSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import { ReadingColumn } from "@/components/layout/ReadingColumn";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <PageHeader
          title="Trash"
          subtitle={`Kept for ${LAUNCH_LIMITS.trashRetentionDays} days, then removed for good.`}
        />
        <ListSkeleton action />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
