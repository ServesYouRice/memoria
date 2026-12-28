import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { ListSkeleton } from "@/components/layout/ListSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import { ReadingColumn } from "@/components/layout/ReadingColumn";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <PageHeader title="Notifications" subtitle="Loading…" />
        <ListSkeleton avatar />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
