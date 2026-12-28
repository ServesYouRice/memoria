import { RouteLoadingSkeleton } from "@/components/RouteLoadingSkeleton";
import { SettingsSkeleton } from "../settings/SettingsSkeleton";

export default function Loading() {
  return (
    <RouteLoadingSkeleton>
      <SettingsSkeleton />
    </RouteLoadingSkeleton>
  );
}
