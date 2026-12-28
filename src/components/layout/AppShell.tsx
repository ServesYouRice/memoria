"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "sonner";
import { useSession, signOutAndRedirect } from "@/lib/auth-client";
import {
  AppBar,
  Avatar,
  Badge,
  Box,
  Button,
  ButtonBase,
  Container,
  Divider,
  Drawer,
  IconButton,
  List,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Stack,
  Toolbar,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import {
  Menu as MenuIcon,
  Search as SearchIcon,
  DashboardOutlined as DashboardIcon,
  FolderOutlined as WorkspacesIcon,
  PeopleAltOutlined as SharedIcon,
  NotificationsNoneOutlined as NotificationsIcon,
  SettingsOutlined as SettingsIcon,
  LogoutOutlined as LogoutIcon,
  DeleteOutlineOutlined as TrashIcon,
  InboxOutlined as InboxIcon,
  AlarmOutlined as RemindersIcon,
  EventNoteOutlined as RecapIcon,
  HelpOutlineOutlined as HelpIcon,
} from "@mui/icons-material";
import { ReadingColumn } from "@/components/layout/ReadingColumn";
import { MemoriaLogo } from "@/components/MemoriaLogo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useUnreadNotifications } from "@/lib/hooks/use-notifications";
import { toImageProxyUrl } from "@/lib/images/proxy-url";
import { AskLauncher } from "@/features/command-palette/AskPalette";
import { SEARCH_INPUT_ID } from "@/app/(signed-in)/search/search-input-id";

const NAV_ITEMS = [
  { label: "Canvases", href: "/dashboard", icon: DashboardIcon },
  { label: "Inbox", href: "/inbox", icon: InboxIcon },
  {
    label: "Shared with me",
    // Shown below 1200px so five entries fit the top bar at 1024px.
    shortLabel: "Shared",
    href: "/shared",
    icon: SharedIcon,
  },
  { label: "Workspaces", href: "/workspaces", icon: WorkspacesIcon },
  { label: "Trash", href: "/trash", icon: TrashIcon },
];

/** Pages reached from the account menu; the phone drawer lists them too. */
const ACCOUNT_ITEMS = [
  { label: "Settings", href: "/settings", icon: SettingsIcon },
  { label: "Reminders", href: "/reminders", icon: RemindersIcon },
  { label: "Weekly recap", href: "/recap", icon: RecapIcon },
  { label: "Help", href: "/help", icon: HelpIcon },
];

const DRAWER_ACCOUNT_ITEMS = ["/reminders", "/recap", "/settings", "/help"].map(
  (href) => ACCOUNT_ITEMS.find((item) => item.href === href)!,
);

function getInitials(name?: string | null, email?: string | null) {
  if (name) return name.charAt(0).toUpperCase();
  if (email) return email.charAt(0).toUpperCase();
  return "U";
}

/** Outer width shared by the top bar and every signed-in page (IMP-087). */
export const SHELL_MAX_WIDTH = "lg" as const;

export interface AppShellProps {
  children: React.ReactNode;
  /** Sets the page in a `ReadingColumn`. */
  readingWidth?: "sm" | "md";
}

/**
 * After a move to another page the keyboard and the screen reader go on in that
 * page, not behind the link that was pressed or, where the old page took that
 * link away, at the top of the document. A field the new page focuses itself
 * keeps the focus. The browser tab's title, which Next.js reads out, says which
 * page it is.
 */
function useFocusAfterPageChange(pathname: string | null) {
  const mainRef = useRef<HTMLDivElement>(null);
  const shownPath = useRef(pathname);
  useEffect(() => {
    if (shownPath.current === pathname) return;
    shownPath.current = pathname;
    const main = mainRef.current;
    if (!main || main.contains(document.activeElement)) return;
    main.focus({ preventScroll: true });
  }, [pathname]);
  return mainRef;
}

/**
 * Shared application shell for authenticated pages: sticky glass top bar
 * with primary navigation, search, notifications, theme toggle, and the
 * user account menu.
 */
export function AppShell({ children, readingWidth }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { data: session } = useSession();
  const mainRef = useFocusAfterPageChange(pathname);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [accountAnchor, setAccountAnchor] = useState<null | HTMLElement>(null);

  const user = session?.user;
  const { data: unreadNotifications = 0 } = useUnreadNotifications(
    Boolean(user),
  );

  const isActive = (href: string) =>
    pathname === href ||
    (href !== "/dashboard" && pathname?.startsWith(`${href}/`));

  const closeAccountMenu = () => setAccountAnchor(null);

  // "⌘ K" on Apple keyboards; set after mount so server HTML matches.
  const [shortcutLabel, setShortcutLabel] = useState("Ctrl K");
  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) setShortcutLabel("⌘ K");
  }, []);

  // Search opens from buttons and a shortcut, not from a link that Next.js
  // would prefetch, so ask for its placeholder here.
  useEffect(() => {
    router.prefetch("/search");
  }, [router]);

  // Ctrl/Cmd+K is the one way into search (IMP-134): it opens the Search
  // page, or on that page puts the cursor back in its field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (pathname === "/search") {
          document.getElementById(SEARCH_INPUT_ID)?.focus();
        } else {
          router.push("/search");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pathname, router]);

  return (
    <Box
      sx={{
        minHeight: "100dvh",
        display: "flex",
        flexDirection: "column",
        bgcolor: "background.default",
      }}
    >
      <Button
        component="a"
        href="#main-content"
        sx={{
          position: "fixed",
          zIndex: (theme) => theme.zIndex.tooltip + 1,
          top: 8,
          left: 8,
          transform: "translateY(-160%)",
          bgcolor: "background.paper",
          "&:focus-visible": { transform: "translateY(0)" },
        }}
      >
        Skip to main content
      </Button>
      <AppBar position="sticky">
        {/* Same outer width as the page, so the logo lines up with titles. */}
        <Container maxWidth={SHELL_MAX_WIDTH}>
          {/* Tighter on the narrowest phones: seven controls fit 320px. */}
          <Toolbar disableGutters sx={{ gap: { xs: 0.5, sm: 1 } }}>
            {/* Mobile menu */}
            <IconButton
              edge="start"
              aria-label="Open navigation menu"
              onClick={() => setDrawerOpen(true)}
              sx={{ display: { xs: "inline-flex", md: "none" } }}
            >
              <MenuIcon />
            </IconButton>

            {/* Brand */}
            <Box
              component={Link}
              href="/dashboard"
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                textDecoration: "none",
                color: "inherit",
                mr: { md: 2 },
              }}
            >
              <MemoriaLogo size={32} />
              <Typography
                variant="h6"
                sx={{ fontWeight: 700, display: { xs: "none", sm: "block" } }}
              >
                Memoria
              </Typography>
            </Box>

            {/* Desktop nav */}
            <Box
              component="nav"
              aria-label="Primary navigation"
              sx={{
                display: { xs: "none", md: "flex" },
                gap: 0.5,
                flexGrow: 1,
              }}
            >
              {NAV_ITEMS.map((item) => (
                <Button
                  key={item.href}
                  component={Link}
                  href={item.href}
                  aria-current={isActive(item.href) ? "page" : undefined}
                  aria-label={item.shortLabel ? item.label : undefined}
                  size="small"
                  startIcon={<item.icon />}
                  sx={{
                    px: 1.5,
                    whiteSpace: "nowrap",
                    color: isActive(item.href)
                      ? "primary.main"
                      : "text.secondary",
                    bgcolor: (theme) =>
                      isActive(item.href)
                        ? alpha(theme.palette.primary.main, 0.08)
                        : "transparent",
                    "&:hover": {
                      bgcolor: (theme) =>
                        alpha(theme.palette.primary.main, 0.08),
                      color: "primary.main",
                    },
                  }}
                >
                  {item.shortLabel ? (
                    <>
                      <Box
                        component="span"
                        sx={{ display: { xs: "inline", lg: "none" } }}
                      >
                        {item.shortLabel}
                      </Box>
                      <Box
                        component="span"
                        sx={{ display: { xs: "none", lg: "inline" } }}
                      >
                        {item.label}
                      </Box>
                    </>
                  ) : (
                    item.label
                  )}
                </Button>
              ))}
            </Box>

            <Box sx={{ flexGrow: { xs: 1, md: 0 } }} />
            {user && <AskLauncher />}

            {/* Actions. Wide screens get a visible search field (IMP-083);
                narrower ones keep the icon. */}
            <ButtonBase
              aria-label="Search"
              aria-keyshortcuts="Control+K Meta+K"
              onClick={() => router.push("/search")}
              sx={{
                display: { xs: "none", lg: "flex" },
                alignItems: "center",
                gap: 1,
                // Narrower until 1536px, so five nav entries still fit.
                width: { lg: 200, xl: 240 },
                height: 40,
                px: 1.5,
                borderRadius: 2,
                border: "1px solid",
                borderColor: "divider",
                bgcolor: "action.hover",
                color: "text.secondary",
                justifyContent: "flex-start",
                "&:hover": { borderColor: "text.secondary" },
                "&.Mui-focusVisible": {
                  outline: "2px solid",
                  outlineColor: "primary.main",
                  outlineOffset: 2,
                },
              }}
            >
              <SearchIcon fontSize="small" />
              <Typography
                variant="body2"
                component="span"
                sx={{ flexGrow: 1, textAlign: "left" }}
              >
                Search…
              </Typography>
              <Box
                component="kbd"
                sx={{
                  fontFamily: "inherit",
                  fontSize: 12,
                  px: 0.75,
                  py: 0.25,
                  borderRadius: 1,
                  border: "1px solid",
                  borderColor: "divider",
                  bgcolor: "background.paper",
                }}
              >
                {shortcutLabel}
              </Box>
            </ButtonBase>
            <Tooltip title="Search">
              <IconButton
                aria-label="Search"
                onClick={() => router.push("/search")}
                sx={{ display: { lg: "none" } }}
              >
                <SearchIcon />
              </IconButton>
            </Tooltip>
            <Tooltip title="Notifications">
              <IconButton
                aria-label={
                  unreadNotifications > 0
                    ? `Notifications, ${unreadNotifications} unread`
                    : "Notifications"
                }
                component={Link}
                href="/notifications"
                sx={{
                  color: isActive("/notifications")
                    ? "primary.main"
                    : undefined,
                }}
              >
                {/* Render no badge at zero: MUI's hidden-badge transform can
                  compute to `none` after a full load and leave a red "0". */}
                {unreadNotifications > 0 ? (
                  <Badge
                    badgeContent={unreadNotifications}
                    color="error"
                    max={99}
                  >
                    <NotificationsIcon />
                  </Badge>
                ) : (
                  <NotificationsIcon />
                )}
              </IconButton>
            </Tooltip>
            <ThemeToggle />
            <Tooltip title="Account">
              <IconButton
                aria-label="Account menu"
                onClick={(e) => setAccountAnchor(e.currentTarget)}
                sx={{ ml: 0.5 }}
              >
                <Avatar
                  src={toImageProxyUrl(user?.image)}
                  sx={{
                    width: 32,
                    height: 32,
                    fontSize: 14,
                    fontWeight: 700,
                    bgcolor: "primary.main",
                    color: "primary.contrastText",
                  }}
                >
                  {getInitials(user?.name, user?.email)}
                </Avatar>
              </IconButton>
            </Tooltip>

            <Menu
              anchorEl={accountAnchor}
              open={Boolean(accountAnchor)}
              onClose={closeAccountMenu}
              anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
              transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
              <Box sx={{ px: 2, py: 1.5 }}>
                <Typography variant="subtitle2" noWrap>
                  {user?.name || "Account"}
                </Typography>
                <Typography
                  variant="caption"
                  noWrap
                  sx={{
                    color: "text.secondary",
                    display: "block",
                  }}
                >
                  {user?.email}
                </Typography>
              </Box>
              <Divider sx={{ mb: 0.5 }} />
              {ACCOUNT_ITEMS.map((item) => (
                <MenuItem
                  key={item.href}
                  component={Link}
                  href={item.href}
                  onClick={closeAccountMenu}
                >
                  <ListItemIcon>
                    <item.icon fontSize="small" />
                  </ListItemIcon>
                  {item.label}
                </MenuItem>
              ))}
              <Divider sx={{ my: 0.5 }} />
              <MenuItem
                onClick={() => {
                  closeAccountMenu();
                  void signOutAndRedirect("/").catch(() => {
                    toast.error("Sign out failed. Please try again.");
                  });
                }}
              >
                <ListItemIcon>
                  <LogoutIcon fontSize="small" />
                </ListItemIcon>
                Sign out
              </MenuItem>
            </Menu>
          </Toolbar>
        </Container>
      </AppBar>

      {/* Mobile drawer */}
      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>
        <Box sx={{ width: 264 }} role="navigation" aria-label="Main navigation">
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, p: 2 }}>
            <MemoriaLogo size={32} />
            <Typography
              variant="h6"
              sx={{
                fontWeight: 700,
              }}
            >
              Memoria
            </Typography>
          </Box>
          <Divider />
          <List>
            {[
              ...NAV_ITEMS,
              {
                label: "Notifications",
                href: "/notifications",
                icon: NotificationsIcon,
              },
              // Same places as the account menu; Settings sits before Help.
              ...DRAWER_ACCOUNT_ITEMS,
            ].map((item) => (
              <ListItem key={item.href} disablePadding>
                <ListItemButton
                  component={Link}
                  href={item.href}
                  selected={isActive(item.href)}
                  aria-current={isActive(item.href) ? "page" : undefined}
                  onClick={() => setDrawerOpen(false)}
                  sx={{ borderRadius: 2, mx: 1 }}
                >
                  <ListItemIcon sx={{ minWidth: 40 }}>
                    <item.icon />
                  </ListItemIcon>
                  <ListItemText primary={item.label} />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
        </Box>
      </Drawer>

      {/* Page content */}
      <Container
        component="main"
        ref={mainRef}
        id="main-content"
        tabIndex={-1}
        maxWidth={SHELL_MAX_WIDTH}
        // Focused only by the skip link and after a page change; a ring around
        // the whole page would mark no control.
        sx={{
          flexGrow: 1,
          py: 4,
          "&:focus-visible": { outline: "none" },
        }}
      >
        {readingWidth ? (
          <ReadingColumn width={readingWidth}>{children}</ReadingColumn>
        ) : (
          children
        )}
      </Container>
      <Divider />
      <Box component="footer" sx={{ py: 2, px: 3 }}>
        <Stack
          direction="row"
          spacing={1}
          useFlexGap
          sx={{
            flexWrap: "wrap",
            justifyContent: "center",
          }}
        >
          <Button component={Link} href="/help" size="small">
            Help
          </Button>
          <Button component={Link} href="/status" size="small">
            Status
          </Button>
          <Button component={Link} href="/privacy" size="small">
            Privacy
          </Button>
          <Button component={Link} href="/terms" size="small">
            Terms
          </Button>
        </Stack>
      </Box>
    </Box>
  );
}
