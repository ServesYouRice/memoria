import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { DashboardSkeleton } from "@/features/dashboard/components/DashboardSkeleton";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <DashboardSkeleton />
    </RouteLoadingSkeleton>
  );
}
