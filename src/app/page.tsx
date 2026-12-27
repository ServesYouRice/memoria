import Image from "next/image";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { env } from "@/lib/env";
import {
  Box,
  Button,
  Container,
  Typography,
  Stack,
  Divider,
  Link,
} from "@mui/material";
import { MemoriaLogo } from "@/components/MemoriaLogo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LandingInteractiveHero } from "@/components/LandingInteractiveHero";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";

// Pictures of a real canvas (IMP-081), one per colour mode. The app sets
// data-theme on <html> before paint, so the matching one shows without a
// flash; both keep fixed dimensions so nothing jumps while they load.
const DARK = '[data-theme="dark"] &';
// Sized through classes, not inline styles: the CSP blocks style attributes.
const FIT_IMAGE = {
  "& img": { display: "block", width: "100%", height: "auto" },
};
const LIGHT_ONLY = {
  ...FIT_IMAGE,
  display: "block",
  [DARK]: { display: "none" },
};
const DARK_ONLY = {
  ...FIT_IMAGE,
  display: "none",
  [DARK]: { display: "block" },
};

const ABILITIES = [
  {
    title: "Put it all in one place",
    text: "Sticky notes, web links, photos and quick sketches sit side by side. Drag them anywhere and zoom in or out.",
    picture: {
      name: "capture",
      width: 560,
      height: 350,
      alt: "A link card, a photo, a drawing and a note on one canvas.",
    },
  },
  {
    title: "Work on it together",
    text: "Invite people by email and choose whether they can edit or only look. You see each other's cursors as you work.",
    picture: {
      name: "share",
      width: 560,
      height: 280,
      alt: "The share window with an email box and a view or edit choice.",
    },
  },
  {
    title: "Take it with you",
    text: "Download any canvas as PNG, PDF, Markdown, or JSON whenever you like.",
    picture: {
      name: "export",
      width: 560,
      height: 431,
      alt: "The download window offering PNG, PDF, Markdown and JSON.",
    },
  },
];

/**
 * IMP-111: what Memoria does that a visitor may not expect. Each line is
 * true in the code today; the limits come from the same constants the
 * product enforces.
 */
const STRENGTHS = [
  {
    title: "A large free allowance",
    text: `Up to ${LAUNCH_LIMITS.canvasesPerUser} canvases, each with up to ${LAUNCH_LIMITS.itemsPerCanvas.toLocaleString("en-US")} items.`,
  },
  {
    title: "AI on your own key, no credits",
    text: "Connect your own AI provider key; Memoria sells no credits. Settings shows the daily limit that guards against runaway use.",
  },
  {
    title: "Agents suggest, you approve",
    text: "AI agents you connect propose changes and wait for your approval, unless you let one edit without asking. You can undo their changes.",
  },
  {
    title: "Keeps working offline",
    text: "Lose your connection and keep editing. Your changes are kept on your device and sent when you are back online.",
  },
  {
    title: "Runs on your own server",
    text: "Host your own copy. Passkeys, two-step codes and exporting everything are part of every copy.",
  },
];

/**
 * What the page offers a visitor, by REGISTRATION_MODE: only an open copy
 * can promise an account. An invited person has a link that opens the
 * sign-up form, so the page itself leads to signing in.
 */
const ENTRY = {
  open: {
    action: { label: "Create account", href: "/auth/register" },
    note: "Already have an account?",
    link: { label: "Sign in", href: "/auth/login" },
    closingTitle: "Start your first canvas",
    closingText: "Make an account, open a canvas and drop in your first note.",
  },
  invite: {
    action: { label: "Sign in", href: "/auth/login" },
    note: "New here? Accounts are by invitation: open the link you were sent.",
    link: null,
    closingTitle: "Back to your canvases",
    closingText:
      "Sign in to carry on. To join, ask the person who runs this copy for an invitation.",
  },
  closed: {
    action: { label: "Sign in", href: "/auth/login" },
    note: "This copy of Memoria takes no new accounts right now.",
    link: null,
    closingTitle: "Back to your canvases",
    closingText: "Sign in to carry on where you left off.",
  },
} as const;

type Picture = { name: string; width: number; height: number; alt: string };

function ModePicture({
  picture,
  eager = false,
}: {
  picture: Picture;
  eager?: boolean;
}) {
  return (
    <>
      {(["light", "dark"] as const).map((mode) => (
        <Box key={mode} sx={mode === "light" ? LIGHT_ONLY : DARK_ONLY}>
          <Image
            src={`/home/${picture.name}-${mode}.webp`}
            width={picture.width}
            height={picture.height}
            alt={picture.alt}
            loading={eager ? "eager" : "lazy"}
            // Already sized and compressed; served as-is.
            unoptimized
          />
        </Box>
      ))}
    </>
  );
}

// Keep public-page tokens server-safe: this page must render before the client
// theme provider exists, so it cannot import the client-only theme module.
// Solid brand surfaces (IMP-079: colours from the logo, no gradients).
const PAGE_SURFACES = {
  navy: "#1c2452",
  hero: "rgba(44,95,201,0.05)",
};
// Navy label on the white button: 4.5:1+ at rest and on the hover/focus tint.
const CTA_LABEL_COLOR = "#1c2452";
const PICTURE_SHADOW = "0 24px 64px rgba(28,36,82,0.16)";

export default async function Home() {
  const session = await auth();

  if (session?.user) {
    redirect("/dashboard");
  }
  const entry = ENTRY[env.REGISTRATION_MODE];

  return (
    <Box sx={{ minHeight: "100dvh", bgcolor: "background.default" }}>
      {/* Top bar */}
      <Container maxWidth="lg">
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            py: 2.5,
          }}
        >
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <MemoriaLogo size={34} />
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              Memoria
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <ThemeToggle />
            <Button href="/auth/login" color="inherit">
              Sign in
            </Button>
          </Stack>
        </Box>
      </Container>

      {/* Hero */}
      <Box sx={{ bgcolor: PAGE_SURFACES.hero }}>
        <Container
          maxWidth="lg"
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "1fr", md: "5fr 7fr" },
            gap: { xs: 5, md: 6 },
            alignItems: "center",
            py: { xs: 6, md: 10 },
          }}
        >
          <Box sx={{ textAlign: { xs: "center", md: "left" }, minWidth: 0 }}>
            <Typography
              variant="h1"
              sx={{
                fontSize: "clamp(2.25rem, 4.5vw, 3.5rem)",
                lineHeight: 1.08,
                mb: 2.5,
              }}
            >
              Your notes, links and pictures on one{" "}
              <Box component="span" sx={{ color: "primary.main" }}>
                big canvas
              </Box>
            </Typography>
            <Typography
              variant="h6"
              component="p"
              sx={{
                color: "text.secondary",
                fontWeight: 400,
                lineHeight: 1.6,
                maxWidth: 480,
                mx: { xs: "auto", md: 0 },
                mb: 4,
              }}
            >
              Lay out your ideas the way you think about them, then share the
              canvas with the people you plan with.
            </Typography>
            <Button href={entry.action.href} variant="contained" size="large">
              {entry.action.label}
            </Button>
            <Typography variant="body2" sx={{ color: "text.secondary", mt: 2 }}>
              {entry.note}
              {entry.link && (
                <>
                  {" "}
                  <Link href={entry.link.href} sx={{ fontWeight: 600 }}>
                    {entry.link.label}
                  </Link>
                </>
              )}
            </Typography>
          </Box>

          <Box
            sx={{
              minWidth: 0,
              borderRadius: 3,
              overflow: "hidden",
              border: "1px solid",
              borderColor: "divider",
              boxShadow: PICTURE_SHADOW,
            }}
          >
            <LandingInteractiveHero />
          </Box>
        </Container>
      </Box>

      {/* What you can do */}
      <Container maxWidth="lg" sx={{ py: { xs: 8, md: 12 } }}>
        <Typography
          variant="h2"
          sx={{
            fontSize: { xs: "2rem", md: "2.5rem" },
            textAlign: "center",
            mb: 6,
          }}
        >
          What you can do
        </Typography>
        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "1fr", md: "repeat(3, 1fr)" },
            gap: { xs: 5, md: 4 },
          }}
        >
          {ABILITIES.map((ability) => (
            <Box key={ability.title} sx={{ minWidth: 0 }}>
              <Box
                sx={{
                  aspectRatio: "8 / 5",
                  overflow: "hidden",
                  borderRadius: 3,
                  border: "1px solid",
                  borderColor: "divider",
                  bgcolor: "background.paper",
                  mb: 2.5,
                  transition:
                    "transform 260ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 260ms cubic-bezier(0.22, 1, 0.36, 1)",
                  "&:hover": {
                    transform: "translateY(-3px)",
                    boxShadow: "0 12px 32px rgba(28,36,82,0.12)",
                  },
                }}
              >
                <ModePicture picture={ability.picture} />
              </Box>
              <Typography variant="h5" component="h3" gutterBottom>
                {ability.title}
              </Typography>
              <Typography
                variant="body1"
                sx={{ color: "text.secondary", lineHeight: 1.7 }}
              >
                {ability.text}
              </Typography>
            </Box>
          ))}
        </Box>
      </Container>

      {/* What sets it apart (IMP-111) */}
      <Container
        component="section"
        aria-labelledby="strengths-heading"
        maxWidth="lg"
        sx={{ pb: { xs: 8, md: 12 } }}
      >
        <Typography
          id="strengths-heading"
          variant="h4"
          component="h2"
          sx={{ mb: 4, textAlign: { xs: "center", md: "left" } }}
        >
          Yours to keep
        </Typography>
        <Box
          component="ul"
          sx={{
            listStyle: "none",
            p: 0,
            m: 0,
            display: "grid",
            gridTemplateColumns: {
              xs: "1fr",
              sm: "repeat(2, 1fr)",
              md: "repeat(3, 1fr)",
            },
            gap: { xs: 3, md: 4 },
          }}
        >
          {STRENGTHS.map((strength) => (
            <Box component="li" key={strength.title} sx={{ minWidth: 0 }}>
              <Typography variant="h6" component="h3" gutterBottom>
                {strength.title}
              </Typography>
              <Typography
                variant="body1"
                sx={{ color: "text.secondary", lineHeight: 1.7 }}
              >
                {strength.text}
              </Typography>
            </Box>
          ))}
        </Box>
      </Container>

      {/* CTA */}
      <Container maxWidth="md" sx={{ pb: { xs: 8, md: 12 } }}>
        <Box
          sx={{
            textAlign: "center",
            px: { xs: 3, md: 8 },
            py: { xs: 6, md: 8 },
            borderRadius: 5,
            background: PAGE_SURFACES.navy,
            color: "common.white",
          }}
        >
          <Typography
            variant="h3"
            gutterBottom
            sx={{ fontSize: { xs: "1.75rem", md: "2.25rem" } }}
          >
            {entry.closingTitle}
          </Typography>
          <Typography sx={{ opacity: 0.9, maxWidth: 480, mx: "auto", mb: 4 }}>
            {entry.closingText}
          </Typography>
          <Button
            href={entry.action.href}
            size="large"
            variant="contained"
            sx={{
              // `background` (not `bgcolor`) so the theme's gradient is
              // replaced; the dark brand shade keeps the label above 4.5:1.
              background: "#fff",
              color: CTA_LABEL_COLOR,
              "&:hover, &:focus-visible": {
                background: "#f1f5f9",
                color: CTA_LABEL_COLOR,
                filter: "none",
              },
            }}
          >
            {entry.action.label}
          </Button>
          <Typography variant="body2" sx={{ opacity: 0.85, mt: 3 }}>
            You can have up to {LAUNCH_LIMITS.canvasesPerUser} canvases per
            account, with up to{" "}
            {LAUNCH_LIMITS.itemsPerCanvas.toLocaleString("en-US")} active items
            per canvas.
          </Typography>
        </Box>
      </Container>

      {/* Footer */}
      <Divider />
      <Container maxWidth="lg">
        <Box
          sx={{
            py: 4,
            display: "flex",
            flexDirection: { xs: "column", md: "row" },
            alignItems: { xs: "flex-start", md: "center" },
            justifyContent: "space-between",
            gap: 2,
          }}
        >
          <Box>
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              Memoria
            </Typography>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
              }}
            >
              A visual canvas for your notes, links and pictures.
            </Typography>
          </Box>
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <Button href="/help" size="small" sx={{ color: "text.secondary" }}>
              Help
            </Button>
            <Button
              href="/status"
              size="small"
              sx={{ color: "text.secondary" }}
            >
              Status
            </Button>
            <Button
              href="/privacy"
              size="small"
              sx={{ color: "text.secondary" }}
            >
              Privacy
            </Button>
            <Button href="/terms" size="small" sx={{ color: "text.secondary" }}>
              Terms
            </Button>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
              }}
            >
              © {new Date().getFullYear()} Memoria.
            </Typography>
          </Stack>
        </Box>
      </Container>
    </Box>
  );
}
