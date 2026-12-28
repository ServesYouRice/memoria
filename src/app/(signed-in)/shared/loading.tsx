import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import {
  CanvasCardSkeleton,
  CardGrid,
} from "@/features/dashboard/components/CanvasCard";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <PageHeader title="Shared with me" subtitle="Loading…" />
      <CardGrid>
        {[0, 1, 2, 3].map((i) => (
          <CanvasCardSkeleton key={i} index={i} />
        ))}
      </CardGrid>
    </RouteLoadingSkeleton>
  );
}
