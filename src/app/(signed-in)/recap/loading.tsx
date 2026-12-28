import { Skeleton } from "@mui/material";
import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { PageHeader } from "@/components/layout/PageHeader";
import { ReadingColumn } from "@/components/layout/ReadingColumn";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <PageHeader
          title="Weekly recap"
          subtitle="What you saved and what could be tidied up"
        />
        <Skeleton variant="rounded" height={240} />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
