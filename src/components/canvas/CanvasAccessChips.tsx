"use client";

import React from "react";
import { Box, Chip, Tooltip } from "@mui/material";
import {
  Language as EmbeddedIcon,
  LockOutlined as PrivateIcon,
  MailOutlined as InvitedIcon,
  PeopleOutlined as SharedIcon,
  Public as PublicIcon,
} from "@mui/icons-material";
import {
  canvasAccessStates,
  type CanvasAccessState,
  type CanvasAccessSummary,
} from "@/lib/sharing/access-summary";

const ICONS: Record<CanvasAccessState["kind"], React.ElementType> = {
  public: PublicIcon,
  embedded: EmbeddedIcon,
  shared: SharedIcon,
  invited: InvitedIcon,
  private: PrivateIcon,
};

/** Who can see a canvas, the same on its card and in its header. */
export function CanvasAccessChips({
  isPublic,
  access,
}: {
  isPublic: boolean;
  access: CanvasAccessSummary;
}) {
  return (
    <Box
      data-testid="canvas-access"
      sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}
    >
      {canvasAccessStates(isPublic, access).map((state) => {
        const Icon = ICONS[state.kind];
        const open = state.kind === "public" || state.kind === "embedded";
        return (
          <Tooltip key={state.kind} title={state.description}>
            <Chip
              size="small"
              variant="outlined"
              color={open ? "primary" : "default"}
              icon={<Icon sx={{ fontSize: "13px !important" }} />}
              label={state.label}
              sx={{
                height: 20,
                fontSize: "0.7rem",
                ...(!open && {
                  color: "text.secondary",
                  borderColor: "divider",
                }),
              }}
            />
          </Tooltip>
        );
      })}
    </Box>
  );
}
