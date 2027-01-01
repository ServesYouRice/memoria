"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  AppBar,
  Box,
  Button,
  Container,
  Toolbar,
  Typography,
} from "@mui/material";
import { useSession } from "@/lib/auth-client";
import { MemoriaLogo } from "@/components/MemoriaLogo";
import { AppShell, SHELL_MAX_WIDTH } from "@/components/layout/AppShell";

/** The pages of `(signed-in)/(info)`: visitors may read them too. */
const INFO_PATHS = ["/help", "/status", "/privacy", "/terms"];

function PublicTopBar({ signInVisible }: { signInVisible: boolean }) {
  return (
    <AppBar position="sticky">
      <Container maxWidth={SHELL_MAX_WIDTH}>
        <Toolbar disableGutters sx={{ gap: 1 }}>
          <Box
            component={Link}
            href="/"
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1,
              textDecoration: "none",
              color: "inherit",
              flexGrow: 1,
            }}
          >
            <MemoriaLogo size={32} />
            <Typography variant="h6" component="span" sx={{ fontWeight: 700 }}>
              Memoria
            </Typography>
          </Box>
          {signInVisible && (
            <Button component={Link} href="/auth/login" variant="contained">
              Sign in
            </Button>
          )}
        </Toolbar>
      </Container>
    </AppBar>
  );
}

/**
 * The frame of every page below the signed-in layout. Signed-in people get the
 * app's own bar on all of them, and it stays mounted on the way from one to the
 * next, Help, Status, Privacy and Terms included. Visitors reach only those
 * four, and get a simple bar with the logo and "Sign in".
 */
export function SiteFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { data: session, isPending } = useSession();

  if (session?.user || !INFO_PATHS.includes(pathname ?? "")) {
    return <AppShell>{children}</AppShell>;
  }

  return (
    <Box sx={{ minHeight: "100dvh", bgcolor: "background.default" }}>
      <PublicTopBar signInVisible={!isPending} />
      <Container
        component="main"
        id="main-content"
        maxWidth={SHELL_MAX_WIDTH}
        sx={{ py: { xs: 4, md: 8 } }}
      >
        {children}
      </Container>
    </Box>
  );
}
