import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { SettingsSkeleton } from "./SettingsSkeleton";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <SettingsSkeleton />
    </RouteLoadingSkeleton>
  );
}
