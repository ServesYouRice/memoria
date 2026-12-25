"use client";

import React, { useRef, useState, Suspense } from "react";
import NextLink from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Box,
  Button,
  Typography,
  Alert,
  CircularProgress,
} from "@mui/material";
import { CheckCircle } from "@mui/icons-material";
import { AuthLayout } from "@/features/auth/components/AuthLayout";
import { VerificationResendForm } from "@/features/auth/components/VerificationResendForm";

const HEADLINE = "One quick check, then you are in.";

type VerificationState =
  | "ready"
  | "loading"
  | "success"
  | "expired"
  | "used"
  | "invalid"
  | "failed-delivery"
  | "error";

function classifyVerificationFailure(
  status: number,
  data: Record<string, unknown>,
): VerificationState {
  const text = [data.code, data.detail, data.message, data.title]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (text.includes("delivery")) return "failed-delivery";
  if (text.includes("expired")) return "expired";
  if (text.includes("already been used") || text.includes("used"))
    return "used";
  if (status === 404 || text.includes("invalid")) return "invalid";
  return "error";
}

function stateCopy(
  state: Exclude<VerificationState, "ready" | "loading" | "success">,
) {
  switch (state) {
    case "expired":
      return "This verification link has expired. Request a new link below.";
    case "used":
      return "This verification link has already been used. Request a new link if you still need one.";
    case "invalid":
      return "This verification link is invalid. Request a new link below.";
    case "failed-delivery":
      return "The verification message could not be delivered. Request a new link below.";
    default:
      return "We could not verify this link. Request a new link below or contact support.";
  }
}

function VerifyEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get("token");
  // The link is used only when the person presses the button (IMP-168):
  // opening, previewing or refreshing the page sends nothing, so a mail
  // scanner or link preview cannot spend the single-use token.
  const [state, setState] = useState<VerificationState>(
    token ? "ready" : "invalid",
  );
  const submitted = useRef(false);

  const verifyEmail = async () => {
    if (!token || submitted.current) return;
    submitted.current = true;
    setState("loading");
    try {
      const response = await fetch("/api/v1/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!response.ok) {
        setState(classifyVerificationFailure(response.status, data));
        return;
      }
      setState("success");
      window.setTimeout(() => router.push("/auth/login?verified=1"), 1200);
    } catch {
      setState("error");
    }
  };

  if (state === "ready" || state === "loading") {
    const busy = state === "loading";
    return (
      <AuthLayout headline={HEADLINE}>
        <Box sx={{ textAlign: "center" }}>
          <Typography
            variant="h4"
            component="h1"
            gutterBottom
            sx={{ fontWeight: 600 }}
          >
            Verify your email
          </Typography>
          <Typography variant="body1" sx={{ color: "text.secondary", mb: 3 }}>
            Press the button to finish setting up your account.
          </Typography>
          <Button
            variant="contained"
            size="large"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void verifyEmail()}
            startIcon={
              busy ? <CircularProgress size={18} color="inherit" /> : undefined
            }
          >
            Verify my email
          </Button>
          <Typography
            role="status"
            variant="body2"
            sx={{ mt: 2, color: "text.secondary", minHeight: "1.5em" }}
          >
            {busy ? "Verifying your email…" : ""}
          </Typography>
        </Box>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout headline={HEADLINE}>
      <Box sx={{ textAlign: "center" }}>
        {state === "success" ? (
          <>
            <CheckCircle sx={{ fontSize: 80, color: "success.main", mb: 2 }} />
            <Typography
              variant="h4"
              component="h1"
              gutterBottom
              sx={{
                fontWeight: 600,
              }}
            >
              Email verified
            </Typography>
            <Typography
              variant="body1"
              sx={{
                color: "text.secondary",
                mb: 3,
              }}
            >
              Your email is verified. Taking you to sign in…
            </Typography>
            <Button
              component={NextLink}
              href="/auth/login?verified=1"
              variant="contained"
              size="large"
            >
              Continue to sign in
            </Button>
          </>
        ) : (
          <>
            <Typography
              variant="h4"
              component="h1"
              gutterBottom
              sx={{
                fontWeight: 600,
              }}
            >
              Verification unavailable
            </Typography>
            <Alert severity="error" sx={{ mb: 3, textAlign: "left" }}>
              {stateCopy(state)}
            </Alert>
            <VerificationResendForm />
            <Button
              component={NextLink}
              href="/auth/login"
              variant="text"
              sx={{ mt: 2 }}
            >
              Back to sign in
            </Button>
          </>
        )}
      </Box>
    </AuthLayout>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<CircularProgress />}>
      <VerifyEmailContent />
    </Suspense>
  );
}
