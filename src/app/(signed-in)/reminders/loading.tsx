import { Skeleton } from "@mui/material";
import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import { ReadingColumn } from "@/components/layout/ReadingColumn";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <PageHeader
          title="Reminders"
          subtitle="Items you asked to see again, soonest first"
        />
        <Skeleton variant="rounded" height={160} />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
