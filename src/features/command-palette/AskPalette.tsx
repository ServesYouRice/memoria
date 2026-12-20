"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { toast } from "sonner";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogContent,
  IconButton,
  InputBase,
  List,
  ListItemButton,
  ListItemText,
  ListSubheader,
  MenuItem,
  Paper,
  Select,
  Skeleton,
  Stack,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import { motion } from "@/lib/theme";
import {
  AutoAwesomeOutlined as AskIcon,
  Close as CloseIcon,
  Send as SendIcon,
} from "@mui/icons-material";
import { apiFetch } from "@/lib/api/fetch-client";
import {
  useApproveSuggestion,
  useExecuteSuggestion,
  useRejectSuggestion,
  useRevertChangeSet,
} from "@/lib/hooks/use-agent-control";
import { hasActiveDialog } from "@/lib/keyboard/shortcuts";
import { ASK_EVENT, type AskEventDetail } from "./ask-event";
import { isAskShortcut } from "./ask-shortcut";
import {
  AI_NOT_SET_UP_MESSAGE,
  AiSetupLink,
  isAiNotSetUp,
} from "@/features/ai/ai-setup";

interface AskSource {
  itemId: string;
  canvasId: string;
  canvasName: string;
  type: string;
  title: string;
  url: string | null;
  href: string;
}

export interface AskResponse {
  answer: string;
  sources: AskSource[];
  suggestion: { id: string; summary: string; kind: string } | null;
  commandRejected: string | null;
  commandError?: string;
  retrievedCount: number;
  scope?: { kind: string; label: string };
}

/** Where a question looks (IMP-101). The server checks the canvas is yours. */
export type AskScope =
  | { kind: "all" }
  | { kind: "canvas"; canvasId: string }
  | { kind: "tag"; tag: string };

interface AskScopeChoices {
  canvases: Array<{ id: string; name: string }>;
  tags: string[];
}

const THIS_CANVAS = "this-canvas";

function scopeValue(scope: AskScope, currentCanvasId?: string | null) {
  if (scope.kind === "canvas")
    return scope.canvasId === currentCanvasId
      ? THIS_CANVAS
      : `canvas:${scope.canvasId}`;
  if (scope.kind === "tag") return `tag:${scope.tag}`;
  return "all";
}

function scopeFromValue(
  value: string,
  currentCanvasId?: string | null,
): AskScope {
  if (value === THIS_CANVAS && currentCanvasId)
    return { kind: "canvas", canvasId: currentCanvasId };
  if (value.startsWith("canvas:"))
    return { kind: "canvas", canvasId: value.slice(7) };
  if (value.startsWith("tag:")) return { kind: "tag", tag: value.slice(4) };
  return { kind: "all" };
}

async function fetchScopeChoices(
  canvasId?: string | null,
): Promise<AskScopeChoices> {
  // The current canvas is asked for by id, so it is offered even when it is
  // not among the most recent canvases (IMP-163).
  const response = await apiFetch(
    canvasId
      ? `/api/v1/ai/ask?canvasId=${encodeURIComponent(canvasId)}`
      : "/api/v1/ai/ask",
  );
  if (!response.ok) return { canvases: [], tags: [] };
  const body = (await response
    .json()
    .catch(() => null)) as AskScopeChoices | null;
  return {
    canvases: Array.isArray(body?.canvases) ? body.canvases : [],
    tags: Array.isArray(body?.tags) ? body.tags : [],
  };
}

const REJECTION_TEXT: Record<string, string> = {
  "not-allowed":
    "That is not something Ask can do. It can create a canvas, move items, make a pile or archive.",
  "unknown-reference":
    "The proposed change named items I could not find, so I left it out.",
  invalid: "The proposed change was not complete, so I left it out.",
};

async function postAsk(
  question: string,
  scope: AskScope,
): Promise<AskResponse> {
  const response = await apiFetch("/api/v1/ai/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, scope }),
  });
  const body = (await response.json().catch(() => null)) as
    (AskResponse & { error?: string; message?: string }) | null;
  if (!response.ok || !body) {
    throw new Error(
      body?.message || body?.error || "Ask is not available right now.",
    );
  }
  return body;
}

/**
 * IMP-068 — one box to ask your boards or tell them what to do. Commands
 * arrive as suggestions; nothing changes until the user approves here (or in
 * Settings → Agents), and an applied change can be undone.
 */
export function AskPalette({
  open,
  onClose,
  canvasId = null,
  initialQuestion = "",
}: {
  open: boolean;
  onClose: () => void;
  /** The canvas Ask was opened on, offered first as "This canvas". */
  canvasId?: string | null;
  /** Typed into the box, not sent (the Search page's bridge, IMP-134). */
  initialQuestion?: string;
}) {
  const theme = useTheme();
  const [choices, setChoices] = useState<AskScopeChoices | null>(null);
  const [scope, setScope] = useState<AskScope>(
    canvasId ? { kind: "canvas", canvasId } : { kind: "all" },
  );
  const fullScreen = useMediaQuery(theme.breakpoints.down("sm"));
  const [question, setQuestion] = useState(initialQuestion);
  const [result, setResult] = useState<AskResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [asking, setAsking] = useState(false);
  const [applying, setApplying] = useState(false);
  // Settled text belongs to the suggestion it was reached for, so finishing
  // an older suggestion can never mark a newer one as done.
  const [settled, setSettled] = useState<{
    suggestionId: string;
    text: string;
  } | null>(null);
  const approve = useApproveSuggestion();
  const execute = useExecuteSuggestion();
  const reject = useRejectSuggestion();
  const revert = useRevertChangeSet();
  const controller = useRef<AbortController | null>(null);
  // The suggestion already approved on the server; a retry after a failed
  // execution must not approve it again (only OPEN suggestions approve).
  const [approvedId, setApprovedId] = useState<string | null>(null);
  // Bumped per question: late approve/dismiss results for an earlier answer
  // are ignored.
  const resultToken = useRef(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetchScopeChoices(canvasId)
      .then((loaded) => {
        if (cancelled) return;
        setChoices(loaded);
        // A canvas that is not the person's own (shared with them) is not
        // offered; Ask falls back to all of their canvases.
        if (canvasId && !loaded.canvases.some((c) => c.id === canvasId))
          setScope((current) =>
            current.kind === "canvas" && current.canvasId === canvasId
              ? { kind: "all" }
              : current,
          );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, canvasId]);

  useEffect(() => {
    if (!open) {
      controller.current?.abort();
      setQuestion("");
      setResult(null);
      setError(null);
      setSettled(null);
      setApprovedId(null);
    }
  }, [open]);

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    const trimmed = question.trim();
    if (trimmed.length < 2 || asking || applying) return;
    resultToken.current += 1;
    setAsking(true);
    setError(null);
    setResult(null);
    setSettled(null);
    setApprovedId(null);
    setNeedsSetup(false);
    try {
      setResult(await postAsk(trimmed, scope));
    } catch (askError) {
      setNeedsSetup(isAiNotSetUp(askError));
      setError(
        askError instanceof Error ? askError.message : "Ask failed. Try again.",
      );
    } finally {
      setAsking(false);
    }
  }

  async function approveSuggestion() {
    const suggestion = result?.suggestion;
    if (!suggestion) return;
    const token = resultToken.current;
    const isCurrent = () => resultToken.current === token;
    setApplying(true);
    setError(null);
    try {
      if (approvedId !== suggestion.id) {
        await approve.mutateAsync(suggestion.id);
        setApprovedId(suggestion.id);
      }
      const executed = (await execute.mutateAsync(suggestion.id)) as {
        executed?: { changeSetId?: string };
      };
      const changeSetId = executed.executed?.changeSetId;
      if (isCurrent())
        setSettled({ suggestionId: suggestion.id, text: "Done." });
      toast.success(
        suggestion.summary,
        changeSetId
          ? {
              action: {
                label: "Undo",
                onClick: () => {
                  revert
                    .mutateAsync(changeSetId)
                    .then(() => toast.success("Undone"))
                    .catch(() => toast.error("That could not be undone"));
                },
              },
            }
          : undefined,
      );
    } catch (applyError) {
      if (!isCurrent()) return;
      setError(
        applyError instanceof Error
          ? applyError.message
          : "The change could not be applied.",
      );
    } finally {
      setApplying(false);
    }
  }

  async function dismissSuggestion() {
    const suggestion = result?.suggestion;
    if (!suggestion) return;
    const token = resultToken.current;
    await reject.mutateAsync(suggestion.id).catch(() => undefined);
    if (resultToken.current !== token) return;
    setSettled({
      suggestionId: suggestion.id,
      text: "Dismissed. Nothing changed.",
    });
  }

  const rejection = result?.commandRejected
    ? result.commandRejected === "failed"
      ? result.commandError || "The change could not be filed."
      : REJECTION_TEXT[result.commandRejected]
    : null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullScreen={fullScreen}
      fullWidth
      maxWidth="sm"
      aria-labelledby="ask-palette-title"
      slotProps={{
        paper: {
          sx: {
            borderRadius: fullScreen ? 0 : 3.5,
            overflow: "hidden",
            animation: fullScreen
              ? undefined
              : `toolbarIn 180ms ${motion.easeOut}`,
          },
        },
      }}
    >
      <Box
        component="form"
        onSubmit={submit}
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          px: 2,
          py: 1.5,
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <AskIcon color="primary" aria-hidden />
        <Typography id="ask-palette-title" sx={visuallyHidden}>
          Ask Memoria
        </Typography>
        <InputBase
          autoFocus
          fullWidth
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask your canvases, or tell them what to do"
          inputProps={{ "aria-label": "Ask Memoria", maxLength: 1000 }}
        />
        <IconButton
          type="submit"
          aria-label="Ask"
          disabled={asking || applying || question.trim().length < 2}
        >
          {asking ? <CircularProgress size={20} /> : <SendIcon />}
        </IconButton>
        {fullScreen && (
          <IconButton aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </IconButton>
        )}
      </Box>
      <Stack
        direction="row"
        spacing={1}
        sx={{
          alignItems: "center",
          px: 2,
          py: 1,
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <Typography
          id="ask-scope-label"
          variant="body2"
          color="text.secondary"
          sx={{ flexShrink: 0 }}
        >
          Looking in
        </Typography>
        <Select
          size="small"
          variant="standard"
          disableUnderline
          value={scopeValue(scope, canvasId)}
          onChange={(event) =>
            setScope(scopeFromValue(String(event.target.value), canvasId))
          }
          disabled={asking || applying}
          labelId="ask-scope-label"
          sx={{ minWidth: 0, maxWidth: "100%", fontSize: "body2.fontSize" }}
          MenuProps={{ slotProps: { paper: { sx: { maxHeight: 360 } } } }}
        >
          {canvasId &&
            (choices === null ||
              choices.canvases.some((c) => c.id === canvasId)) && (
              <MenuItem value={THIS_CANVAS}>This canvas</MenuItem>
            )}
          <MenuItem value="all">All canvases</MenuItem>
          {scope.kind === "tag" && !choices?.tags.includes(scope.tag) && (
            <MenuItem value={`tag:${scope.tag}`}>Tag “{scope.tag}”</MenuItem>
          )}
          {choices && choices.canvases.length > 0 && (
            <ListSubheader>One canvas</ListSubheader>
          )}
          {choices?.canvases
            .filter((c) => c.id !== canvasId)
            .map((c) => (
              <MenuItem key={c.id} value={`canvas:${c.id}`}>
                {c.name}
              </MenuItem>
            ))}
          {choices && choices.tags.length > 0 && (
            <ListSubheader>One tag</ListSubheader>
          )}
          {choices?.tags.map((tag) => (
            <MenuItem key={tag} value={`tag:${tag}`}>
              Tag “{tag}”
            </MenuItem>
          ))}
        </Select>
      </Stack>
      <DialogContent sx={{ minHeight: 140 }}>
        {asking && (
          <Stack
            spacing={1.25}
            sx={{ py: 1 }}
            aria-busy="true"
            aria-live="polite"
          >
            <Skeleton variant="text" width="88%" height={24} />
            <Skeleton variant="text" width="72%" height={24} />
            <Skeleton variant="rounded" height={48} sx={{ mt: 0.5 }} />
          </Stack>
        )}
        {!result && !error && !asking && (
          <Stack spacing={2}>
            <Typography variant="body2" color="text.secondary">
              Answers come only from your own canvases, and any proposed changes
              wait for your approval.
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              sx={{ flexWrap: "wrap" }}
            >
              {[
                "Summarise what I saved recently",
                "Find links I haven't organised yet",
                "Group related notes into a new canvas",
              ].map((prompt) => (
                <Chip
                  key={prompt}
                  label={prompt}
                  size="small"
                  variant="outlined"
                  onClick={() => setQuestion(prompt)}
                  sx={{
                    cursor: "pointer",
                    transition: `border-color 150ms ${motion.easeOut}, background-color 150ms ${motion.easeOut}`,
                    "&:hover": {
                      borderColor: "primary.main",
                      bgcolor: "action.hover",
                    },
                  }}
                />
              ))}
            </Stack>
          </Stack>
        )}
        {error &&
          (needsSetup ? (
            <Alert severity="info" sx={{ mb: 2 }}>
              {AI_NOT_SET_UP_MESSAGE} <AiSetupLink onClick={onClose} />
            </Alert>
          ) : (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          ))}
        {result && (
          <Stack spacing={2}>
            {result.scope && (
              <Typography variant="caption" color="text.secondary">
                Looked in: {result.scope.label}
              </Typography>
            )}
            <Typography sx={{ whiteSpace: "pre-wrap" }}>
              {result.answer}
            </Typography>
            {result.sources.length > 0 && (
              <Box>
                <Typography variant="overline" color="text.secondary">
                  From your items
                </Typography>
                <List dense disablePadding>
                  {result.sources.map((source) => (
                    <ListItemButton
                      key={source.itemId}
                      component={Link}
                      href={source.href}
                      onClick={onClose}
                      sx={{ borderRadius: 1 }}
                    >
                      <ListItemText
                        primary={source.title}
                        secondary={`${source.canvasName}${source.url ? ` · ${source.url}` : ""}`}
                        slotProps={{
                          primary: { noWrap: true },
                          secondary: { noWrap: true },
                        }}
                      />
                    </ListItemButton>
                  ))}
                </List>
              </Box>
            )}
            {rejection && <Alert severity="info">{rejection}</Alert>}
            {result.suggestion && (
              <Paper variant="outlined" sx={{ p: 2 }}>
                <Typography variant="overline" color="text.secondary">
                  Suggested change
                </Typography>
                <Typography sx={{ mb: 1.5 }}>
                  {result.suggestion.summary}
                </Typography>
                {settled?.suggestionId === result.suggestion.id ? (
                  <Typography variant="body2" color="text.secondary">
                    {settled.text}
                  </Typography>
                ) : (
                  <Stack direction="row" spacing={1}>
                    <Button
                      variant="contained"
                      onClick={() => void approveSuggestion()}
                      disabled={applying}
                    >
                      {applying
                        ? "Applying…"
                        : approvedId === result.suggestion.id
                          ? "Retry"
                          : "Approve"}
                    </Button>
                    <Button
                      onClick={() => void dismissSuggestion()}
                      disabled={applying}
                    >
                      Dismiss
                    </Button>
                  </Stack>
                )}
              </Paper>
            )}
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}

const visuallyHidden = {
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
} as const;

/**
 * Opens Ask from anywhere in the app shell: Ctrl/⌘+J on desktop, a search
 * bar in the top bar on phones.
 */
export function AskLauncher() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const canvasMatch = pathname?.match(/^\/canvas\/([^/?#]+)/);
  const canvasId = canvasMatch ? decodeURIComponent(canvasMatch[1]!) : null;
  const [initialQuestion, setInitialQuestion] = useState("");
  const close = useCallback(() => {
    setOpen(false);
    setInitialQuestion("");
  }, []);

  // The Search page hands over what was typed; it waits in the box.
  useEffect(() => {
    const onAsk = (event: Event) => {
      const detail = (event as CustomEvent<AskEventDetail>).detail;
      setInitialQuestion(
        typeof detail?.question === "string" ? detail.question : "",
      );
      setOpen(true);
    };
    window.addEventListener(ASK_EVENT, onAsk);
    return () => window.removeEventListener(ASK_EVENT, onAsk);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isAskShortcut(event)) return;
      if (!open && hasActiveDialog()) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <>
      <Tooltip title="Ask Memoria (Ctrl+J)">
        <IconButton
          aria-label="Ask Memoria"
          aria-keyshortcuts="Control+J Meta+J"
          onClick={() => setOpen(true)}
        >
          <AskIcon />
        </IconButton>
      </Tooltip>
      {/* Mounted only while open, so the shell carries no AI state. */}
      {open && (
        <AskPalette
          open
          onClose={close}
          canvasId={canvasId}
          initialQuestion={initialQuestion}
        />
      )}
    </>
  );
}
