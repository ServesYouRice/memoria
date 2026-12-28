import React from "react";
import { Box } from "@mui/material";

/**
 * Wraps the placeholder a route shows while its page is on the way. The
 * children draw the shape of that page; it stands inside the app shell, so the
 * top bar stays where it is. It claims nothing about state.
 */
export function RouteLoadingSkeleton({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Box aria-busy="true" data-testid="route-loading">
      <Box
        component="span"
        sx={{
          position: "absolute",
          width: "1px",
          height: "1px",
          overflow: "hidden",
          clipPath: "inset(50%)",
          whiteSpace: "nowrap",
        }}
      >
        Loading…
      </Box>
      {children}
    </Box>
  );
}
