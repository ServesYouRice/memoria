"use client";

import React from "react";
import { Box, Skeleton } from "@mui/material";
import { PageHeader } from "@/components/layout/PageHeader";
import { TOUCH_TARGET } from "@/lib/theme";
import { CanvasCardSkeleton, CardGrid } from "./CanvasCard";

/**
 * Loading fallback for the dashboard route's Suspense boundary. Mirrors the
 * shape of DashboardContent (page header + canvas card grid) so users see the
 * familiar layout instead of a blank flash while the client bundle and data
 * hydrate.
 */
export function DashboardSkeleton() {
  return (
    <>
      <PageHeader
        compactOnPhones
        title="My canvases"
        subtitle={<Skeleton width={120} />}
        actions={
          <>
            <Skeleton
              variant="rounded"
              sx={{
                width: { xs: 88, sm: 110 },
                height: { xs: TOUCH_TARGET, sm: 40 },
              }}
            />
            <Skeleton
              variant="rounded"
              sx={{
                width: { xs: TOUCH_TARGET, sm: 146 },
                height: { xs: TOUCH_TARGET, sm: 40 },
              }}
            />
          </>
        }
      />

      {/* StarterRow: "Save a link" and "Open Inbox". */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          gap: 1.5,
          mb: { xs: 2, sm: 3 },
        }}
      >
        {[0, 1].map((tile) => (
          <Skeleton
            key={tile}
            variant="rounded"
            sx={{ height: { xs: 48, sm: 64 }, borderRadius: 3 }}
          />
        ))}
      </Box>

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr", md: "minmax(0, 1fr) 320px" },
          gap: 3,
          alignItems: "start",
        }}
      >
        <Box>
          <CardGrid>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <CanvasCardSkeleton key={i} index={i} />
            ))}
          </CardGrid>
        </Box>
        <Box sx={{ display: { xs: "none", md: "block" } }}>
          <Skeleton variant="rounded" height={320} />
        </Box>
      </Box>
    </>
  );
}
