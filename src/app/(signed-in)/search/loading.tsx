import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { ReadingColumn } from "@/components/layout/ReadingColumn";
import { SearchSkeleton } from "./SearchSkeleton";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <ReadingColumn>
        <SearchSkeleton />
      </ReadingColumn>
    </RouteLoadingSkeleton>
  );
}
