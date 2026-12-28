import { Skeleton } from "@mui/material";
import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import { WorkspaceCardsSkeleton } from "./WorkspaceCardsSkeleton";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <PageHeader
        title="Workspaces"
        subtitle="Organize your canvases into workspaces"
        actions={<Skeleton variant="rounded" width={168} height={40} />}
      />
      <WorkspaceCardsSkeleton />
    </RouteLoadingSkeleton>
  );
}
