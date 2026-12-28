import React from "react";
import { Skeleton } from "@mui/material";
import { PageHeader } from "@/components/layout/PageHeader";

/** The search page before its field is ready. */
export function SearchSkeleton() {
  return (
    <>
      <PageHeader
        title="Search"
        subtitle="Find notes, bookmarks, and items across all your canvases"
      />
      <Skeleton variant="rounded" height={56} sx={{ mb: 2 }} />
      <Skeleton variant="rounded" height={300} sx={{ borderRadius: 4 }} />
    </>
  );
}
