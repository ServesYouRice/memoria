"use client";

import React, { useId, useMemo, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Divider,
  FormControl,
  FormControlLabel,
  FormGroup,
  FormLabel,
  Paper,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import SmartToyIcon from "@mui/icons-material/SmartToy";

interface ConsentFormProps {
  ticket: string;
  clientName: string;
  redirectHost: string;
  canvases: Array<{ id: string; name: string }>;
}

/** Access levels, least first (IMP-164). The server enforces the choice. */
type Access = "read" | "contribute" | "edit";

const ACCESS_CHOICES: Array<{ value: Access; label: string; detail: string }> =
  [
    {
      value: "read",
      label: "Read only",
      detail: "Read and search the canvases you pick.",
    },
    {
      value: "contribute",
      label: "Read and add",
      detail:
        "Also save links and notes to your Inbox, comment, and suggest changes you approve.",
    },
    {
      value: "edit",
      label: "Also edit without asking",
      detail: "Also add and rearrange items directly. You can undo.",
    },
  ];

export function ConsentForm({
  ticket,
  clientName,
  redirectHost,
  canvases,
}: ConsentFormProps) {
  // Nothing is picked until the person picks it (IMP-164).
  const [selected, setSelected] = useState<string[]>([]);
  const [access, setAccess] = useState<Access>("read");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  // Picked canvases stay in the list while searching.
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return canvases;
    return canvases.filter(
      (canvas) =>
        selected.includes(canvas.id) ||
        canvas.name.toLowerCase().includes(needle),
    );
  }, [canvases, query, selected]);

  function toggle(canvasId: string) {
    setSelected((current) =>
      current.includes(canvasId)
        ? current.filter((id) => id !== canvasId)
        : [...current, canvasId],
    );
  }

  async function decide(approve: boolean) {
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticket,
          approve,
          canvasIds: selected,
          access,
          allowDirectWrites: access === "edit",
        }),
      });
      const body = (await response.json()) as {
        redirectTo?: string;
        error_description?: string;
        detail?: string;
      };
      if (!response.ok || !body.redirectTo) {
        throw new Error(
          body.error_description || body.detail || "Something went wrong.",
        );
      }
      window.location.assign(body.redirectTo);
    } catch (decisionError) {
      setError(
        decisionError instanceof Error
          ? decisionError.message
          : "Something went wrong.",
      );
      setPending(false);
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: { xs: 2.5, sm: 3.5 }, borderRadius: 3 }}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", mb: 2 }}>
        <SmartToyIcon color="primary" />
        <Typography variant="h6" component="h1" sx={{ fontWeight: 700 }}>
          Allow {clientName} to use Memoria?
        </Typography>
      </Stack>

      <Alert severity="info" sx={{ mb: 2.5 }}>
        Only continue if you started this from <strong>{redirectHost}</strong>.
        You can turn this access off any time in Settings.
      </Alert>

      <FormControl component="fieldset" sx={{ mb: 2, width: "100%" }}>
        <FormLabel
          component="legend"
          sx={{ fontWeight: 700, color: "text.primary", mb: 0.5 }}
        >
          What it may do
        </FormLabel>
        <RadioGroup
          name={`${ids}-access`}
          value={access}
          onChange={(event) => setAccess(event.target.value as Access)}
        >
          {ACCESS_CHOICES.map((choice) => (
            <FormControlLabel
              key={choice.value}
              value={choice.value}
              control={<Radio />}
              sx={{ alignItems: "flex-start", mb: 0.5 }}
              label={
                <Box sx={{ pt: 1 }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {choice.label}
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    {choice.detail}
                  </Typography>
                </Box>
              }
            />
          ))}
        </RadioGroup>
      </FormControl>

      <Divider sx={{ mb: 2 }} />

      <Typography
        id={`${ids}-canvases`}
        variant="subtitle2"
        component="h2"
        sx={{ fontWeight: 700, mb: 1 }}
      >
        Canvases it may use
      </Typography>
      {canvases.length === 0 ? (
        <Alert severity="warning" sx={{ mb: 2 }}>
          You have no canvases yet. Create one first.
        </Alert>
      ) : (
        <Box sx={{ mb: 2 }}>
          <TextField
            type="search"
            size="small"
            fullWidth
            label="Find a canvas"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            slotProps={{ htmlInput: { role: "searchbox" } }}
            sx={{ mb: 1 }}
          />
          <Stack
            direction="row"
            sx={{ alignItems: "center", justifyContent: "space-between" }}
          >
            <Typography variant="body2" role="status" aria-live="polite">
              {selected.length} of {canvases.length} selected
            </Typography>
            <Button
              size="small"
              disabled={selected.length === 0}
              onClick={() => setSelected([])}
            >
              Clear
            </Button>
          </Stack>
          <FormGroup
            aria-labelledby={`${ids}-canvases`}
            sx={{
              maxHeight: 280,
              overflowY: "auto",
              overflowX: "hidden",
              flexWrap: "nowrap",
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              px: 1,
            }}
          >
            {shown.map((canvas) => (
              <FormControlLabel
                key={canvas.id}
                sx={{ mr: 0, alignItems: "flex-start", minWidth: 0 }}
                control={
                  <Checkbox
                    id={`oauth-canvas-${canvas.id}`}
                    checked={selected.includes(canvas.id)}
                    onChange={() => toggle(canvas.id)}
                    slotProps={{ input: { "aria-label": canvas.name } }}
                  />
                }
                label={
                  <Typography
                    variant="body2"
                    sx={{ pt: 1.1, overflowWrap: "anywhere" }}
                  >
                    {canvas.name}
                  </Typography>
                }
              />
            ))}
            {shown.length === 0 && (
              <Typography variant="body2" sx={{ py: 1 }}>
                No canvas matches.
              </Typography>
            )}
          </FormGroup>
        </Box>
      )}

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      <Stack
        direction="row"
        spacing={1.5}
        sx={{ justifyContent: "flex-end", flexWrap: "wrap" }}
      >
        <Button
          variant="text"
          disabled={pending}
          onClick={() => void decide(false)}
        >
          Deny
        </Button>
        <Button
          variant="contained"
          disabled={pending || selected.length === 0}
          onClick={() => void decide(true)}
        >
          Allow access
        </Button>
      </Stack>
    </Paper>
  );
}
