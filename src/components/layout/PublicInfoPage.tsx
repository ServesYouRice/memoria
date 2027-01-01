"use client";

import Link from "next/link";
import { Box, Button, Divider, Stack, Typography } from "@mui/material";
import { ReadingColumn } from "@/components/layout/ReadingColumn";

/**
 * Help, Status, Privacy and Terms. The bar around them comes from the layout
 * (`SiteFrame`): they never require a session, and their content renders the
 * same with and without one.
 */
export function PublicInfoPage({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <ReadingColumn width="md">
      <Typography component="h1" variant="h2" sx={{ textWrap: "balance" }}>
        {title}
      </Typography>
      <Typography
        sx={{
          color: "text.secondary",
          mt: 2,
          mb: 5,
          textWrap: "pretty",
        }}
      >
        {description}
      </Typography>
      <Stack spacing={4}>{children}</Stack>
      <Divider sx={{ my: 5 }} />
      <Stack
        direction="row"
        useFlexGap
        spacing={2}
        sx={{
          flexWrap: "wrap",
        }}
      >
        <Button component={Link} href="/help">
          Help
        </Button>
        <Button component={Link} href="/status">
          Status
        </Button>
        <Button component={Link} href="/privacy">
          Privacy
        </Button>
        <Button component={Link} href="/terms">
          Terms
        </Button>
      </Stack>
    </ReadingColumn>
  );
}

export function InfoSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const id = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return (
    <Box component="section" id={id} sx={{ scrollMarginTop: 80 }}>
      <Typography
        component="h2"
        variant="h5"
        gutterBottom
        sx={{ textWrap: "balance" }}
      >
        {title}
      </Typography>
      <Typography
        component="div"
        sx={{
          color: "text.secondary",
          lineHeight: 1.75,
          textWrap: "pretty",
        }}
      >
        {children}
      </Typography>
    </Box>
  );
}
