import React from "react";
import { Box, Paper, Skeleton } from "@mui/material";

/** Placeholder for a bordered list: two lines of text, and a leading avatar
 * or a trailing button where the real rows have one. */
export function ListSkeleton({
  rows = 5,
  avatar = false,
  action = false,
}: {
  rows?: number;
  avatar?: boolean;
  action?: boolean;
}) {
  return (
    <Paper variant="outlined" sx={{ borderRadius: 3 }}>
      {Array.from({ length: rows }, (_, row) => (
        <Box
          key={row}
          sx={{ display: "flex", alignItems: "center", gap: 2, p: 2 }}
        >
          {avatar && <Skeleton variant="circular" width={40} height={40} />}
          <Box sx={{ flexGrow: 1 }}>
            <Skeleton width="60%" height={22} />
            <Skeleton width="30%" height={16} />
          </Box>
          {action && <Skeleton variant="rounded" width={88} height={32} />}
        </Box>
      ))}
    </Paper>
  );
}
