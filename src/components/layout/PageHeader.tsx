"use client";

import React from "react";
import { Box, Typography } from "@mui/material";

export interface PageHeaderProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Action buttons rendered to the right of the title. */
  actions?: React.ReactNode;
  /** Phones: keep the actions beside a smaller title. They must be short. */
  compactOnPhones?: boolean;
}

/** Standard page heading block: title + optional subtitle and actions row. */
export function PageHeader({
  title,
  subtitle,
  actions,
  compactOnPhones = false,
}: PageHeaderProps) {
  return (
    <Box
      sx={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: { xs: "flex-start", sm: "center" },
        flexDirection: { xs: compactOnPhones ? "row" : "column", sm: "row" },
        gap: { xs: compactOnPhones ? 1 : 2, sm: 2 },
        mb: { xs: compactOnPhones ? 2 : 4, sm: 4 },
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        <Typography
          variant="h4"
          component="h1"
          sx={{
            fontWeight: 700,
            overflowWrap: "anywhere",
            ...(compactOnPhones && { fontSize: { xs: "1.5rem", sm: null } }),
          }}
        >
          {title}
        </Typography>
        {subtitle && (
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              mt: 0.5,
            }}
          >
            {subtitle}
          </Typography>
        )}
      </Box>
      {actions && (
        <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap", flexShrink: 0 }}>
          {actions}
        </Box>
      )}
    </Box>
  );
}
