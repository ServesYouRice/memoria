import React from "react";
import { Box, Paper, Skeleton, Stack, Typography } from "@mui/material";
import { PageHeader } from "@/components/layout/PageHeader";
import { visibleSettingsSections } from "./sections";

/** Settings while a group loads: the menu beside it, or the tabs on a phone. */
export function SettingsSkeleton() {
  const groups = visibleSettingsSections(false);
  return (
    <>
      <PageHeader title="Settings" />
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: {
            xs: "minmax(0, 1fr)",
            md: "220px minmax(0, 1fr)",
          },
          gap: { xs: 2, md: 5 },
          alignItems: "start",
        }}
      >
        <Box sx={{ display: { xs: "none", md: "block" } }}>
          {groups.map((group) => (
            <Box
              key={group.id}
              sx={{ display: "flex", alignItems: "center", height: 52, px: 2 }}
            >
              <Skeleton width={`${Math.min(group.label.length * 5, 90)}%`} />
            </Box>
          ))}
        </Box>
        <Box
          sx={{
            display: { xs: "flex", md: "none" },
            alignItems: "center",
            gap: 3,
            height: 48,
            overflow: "hidden",
            borderBottom: 1,
            borderColor: "divider",
            mb: 1,
          }}
        >
          {groups.map((group) => (
            <Skeleton key={group.id} width={90} sx={{ flexShrink: 0 }} />
          ))}
        </Box>
        <Box sx={{ minWidth: 0, maxWidth: 760 }}>
          <Typography variant="h5" component="div">
            <Skeleton width={180} />
          </Typography>
          <Typography variant="body2" component="div" sx={{ mt: 0.5, mb: 3 }}>
            <Skeleton width="70%" />
          </Typography>
          <Stack spacing={3}>
            {[0, 1].map((card) => (
              <Paper
                key={card}
                variant="outlined"
                sx={{ p: { xs: 2.5, sm: 3.5 }, borderRadius: 3 }}
              >
                <Skeleton width={160} height={32} sx={{ mb: 2.5 }} />
                <Skeleton variant="rounded" height={56} sx={{ mb: 2 }} />
                <Skeleton variant="rounded" width={140} height={40} />
              </Paper>
            ))}
          </Stack>
        </Box>
      </Box>
    </>
  );
}
