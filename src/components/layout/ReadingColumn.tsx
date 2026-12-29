"use client";

import React from "react";
import { Box } from "@mui/material";

/**
 * The left-aligned inner column of a narrow reading page. The page keeps the
 * shared outer width, so titles line up with the top bar on every page.
 */
export function ReadingColumn({
  width = "md",
  children,
}: {
  width?: "sm" | "md";
  children: React.ReactNode;
}) {
  return (
    <Box
      data-testid="reading-column"
      sx={{ maxWidth: (theme) => theme.breakpoints.values[width] }}
    >
      {children}
    </Box>
  );
}
