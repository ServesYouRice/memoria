import { Skeleton } from "@mui/material";
import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { ReadingColumn } from "@/components/layout/ReadingColumn";

/** For Help, Status, Privacy and Terms: a title, a line under it, and text. */
export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <Skeleton variant="text" width="40%" height={72} />
        <Skeleton variant="text" width="70%" sx={{ mb: 5 }} />
        <Skeleton variant="rounded" height={320} />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
