"use client";

import React from "react";
import NextLink from "next/link";
import { Alert, Button } from "@mui/material";
import {
  describeSyncProblem,
  type SyncProblem,
} from "@/features/canvas/save-status";
import { loginUrl } from "@/lib/api/fetch-client";
import { TOUCH_TARGET } from "@/lib/theme";

export interface SyncProblemNoticeProps {
  canvasId: string;
  problem: SyncProblem;
  /** Edits the server has not stored. */
  unsavedChanges: number;
  deviceCopyFailed?: boolean;
  onDismiss?: () => void;
}

/** The strip under the canvas header: why edits do not sync, and what to do. */
export function SyncProblemNotice({
  canvasId,
  problem,
  unsavedChanges,
  deviceCopyFailed = false,
  onDismiss,
}: SyncProblemNoticeProps) {
  // Leaving the page would lose edits that exist only in this tab.
  const onlyInThisTab = deviceCopyFailed && unsavedChanges > 0;
  const { message } = describeSyncProblem(problem, {
    unsavedChanges,
    deviceCopyFailed,
  });
  const buttonSx = {
    whiteSpace: "nowrap",
    "@media (pointer: coarse)": { minHeight: TOUCH_TARGET },
  } as const;
  const action =
    problem === "signedOut" ? (
      <Button
        color="inherit"
        size="small"
        variant="outlined"
        component={NextLink}
        href={loginUrl(`/canvas/${canvasId}`)}
        prefetch={false}
        {...(onlyInThisTab ? { target: "_blank" } : {})}
        sx={buttonSx}
      >
        {onlyInThisTab ? "Sign in (new tab)" : "Sign in"}
      </Button>
    ) : problem === "tooLarge" ? undefined : (
      <Button color="inherit" size="small" onClick={onDismiss} sx={buttonSx}>
        Got it
      </Button>
    );
  return (
    <Alert
      severity={
        problem === "signedOut" || problem === "tooLarge" ? "warning" : "error"
      }
      action={action}
      data-testid="sync-problem"
      sx={{
        borderRadius: 0,
        py: 0.25,
        alignItems: "center",
        "& .MuiAlert-action": { pt: 0, alignItems: "center" },
      }}
    >
      {message}
    </Alert>
  );
}
