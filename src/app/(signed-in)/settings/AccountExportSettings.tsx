"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Alert,
  Button,
  List,
  ListItem,
  ListItemText,
  Stack,
  Typography,
} from "@mui/material";
import { DownloadOutlined as DownloadIcon } from "@mui/icons-material";
import {
  SHARE_SHEET_MAX_BYTES,
  saveFromServer,
  savesThroughShareSheet,
} from "@/lib/save-file";

const ENDPOINT = "/api/v1/users/account/exports";
const POLL_MS = 2_000;
const SHOWN_EXPORTS = 5;

interface AccountExport {
  id: string;
  status:
    "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "EXPIRED";
  byteSize: string | null;
  lastError: string | null;
  cancelRequestedAt: string | null;
  expiresAt: string;
  createdAt: string;
  downloadReady: boolean;
}

const isActive = (entry: AccountExport) =>
  entry.status === "QUEUED" || entry.status === "RUNNING";
const hasExpired = (entry: AccountExport) =>
  new Date(entry.expiresAt).getTime() <= Date.now();
const downloadUrl = (id: string) => `${ENDPOINT}/${id}/download`;

/** As the download route names the file. */
const fileName = (entry: AccountExport) =>
  `memoria-account-${new Date(entry.createdAt).toISOString().slice(0, 10)}.jsonl.gz`;

/** An iPhone or iPad saves the file through the share sheet, unless it is too large to hold in memory. */
const sharesFile = (entry: AccountExport) =>
  savesThroughShareSheet() &&
  entry.byteSize !== null &&
  Number(entry.byteSize) <= SHARE_SHEET_MAX_BYTES;

function formatDateTime(value: string) {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusLine(entry: AccountExport) {
  if (entry.status === "QUEUED") return "Waiting to start";
  if (entry.status === "RUNNING") return "Being prepared";
  if (entry.status === "FAILED") {
    return `Could not be prepared${entry.lastError ? `: ${entry.lastError}` : ""}`;
  }
  if (!entry.downloadReady) return "Expired, the file is removed";
  const size = entry.byteSize ? `${formatSize(Number(entry.byteSize))}, ` : "";
  return `Ready: ${size}available until ${formatDateTime(entry.expiresAt)}`;
}

/** Loads the file and opens the sheet, or leaves a message with a Save button. */
async function saveThroughSheet(entry: AccountExport) {
  const loading = toast.loading("Loading your file…");
  try {
    await saveFromServer(downloadUrl(entry.id), fileName(entry));
  } catch {
    toast.error("Could not load your file. Try again from the list below.");
  } finally {
    toast.dismiss(loading);
  }
}

/**
 * The account download: ask for one, and come back to it later. The list
 * comes from the server, so a reload or another device shows the same
 * exports; it is read again while one is being prepared.
 */
export function AccountExportSettings() {
  const [exports, setExports] = useState<AccountExport[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  // The export asked for on this page downloads by itself once it is ready.
  const awaitedRef = useRef<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(ENDPOINT, { signal });
      if (!response.ok) throw new Error("Failed to list account exports");
      const body = (await response.json()) as { exports: AccountExport[] };
      if (signal?.aborted) return;
      setExports(body.exports);
      setLoadFailed(false);
      const awaited = body.exports.find(
        (entry) => entry.id === awaitedRef.current,
      );
      if (!awaited || isActive(awaited)) return;
      awaitedRef.current = null;
      if (awaited.downloadReady && sharesFile(awaited)) {
        await saveThroughSheet(awaited);
      } else if (awaited.downloadReady) {
        const anchor = document.createElement("a");
        anchor.href = downloadUrl(awaited.id);
        anchor.download = "";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        toast.success("Your file is ready. The download has started.");
      } else if (awaited.status === "FAILED") {
        toast.error(awaited.lastError || "Account export failed");
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError") setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const active = exports?.find(isActive);
  const activeId = active?.id;
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      await load(controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(poll, POLL_MS);
    };
    timer = window.setTimeout(poll, POLL_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [activeId, load]);

  const start = async () => {
    setStarting(true);
    try {
      const response = await fetch(ENDPOINT, { method: "POST" });
      if (!response.ok) throw new Error("Failed to queue account export");
      const created = (await response.json()) as AccountExport;
      awaitedRef.current = created.id;
      setExports((current) => [
        created,
        ...(current ?? []).filter((entry) => entry.id !== created.id),
      ]);
    } catch {
      toast.error("Could not start the account export. Try again.");
    } finally {
      setStarting(false);
    }
  };

  const cancel = async (id: string) => {
    setCancelling(id);
    try {
      const response = await fetch(`${ENDPOINT}/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Failed to cancel account export");
      if (awaitedRef.current === id) awaitedRef.current = null;
      setExports((current) =>
        (current ?? []).filter((entry) => entry.id !== id),
      );
      toast.info("Account export cancelled");
    } catch {
      toast.error("Could not cancel the account export. Try again.");
    } finally {
      setCancelling(null);
    }
  };

  const download = (event: React.MouseEvent, entry: AccountExport) => {
    // The page may have been open since before the file expired.
    if (hasExpired(entry)) {
      event.preventDefault();
      toast.info("This file has expired. Ask for a new one.");
      void load();
      return;
    }
    if (!sharesFile(entry)) return;
    event.preventDefault();
    void saveThroughSheet(entry);
  };

  const recent = (exports ?? [])
    .filter((entry) => !entry.cancelRequestedAt && entry.status !== "CANCELLED")
    .slice(0, SHOWN_EXPORTS);

  return (
    <>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 2 }}>
        Download one file with everything you have stored: your profile,
        workspaces, canvases, items, sharing settings, comments, activity,
        preferences and uploaded files. It is prepared in the background: you
        can leave this page and come back for it. The file is removed 24 hours
        after it is ready.
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 2 }}>
        Older downloads can miss some entries. If you kept one, download your
        data again.
      </Typography>
      <Button
        variant="outlined"
        startIcon={<DownloadIcon />}
        onClick={start}
        disabled={starting || Boolean(active)}
      >
        {starting || active
          ? "Building secure archive…"
          : "Download account data"}
      </Button>

      {loadFailed && (
        <Alert
          severity="warning"
          sx={{ mt: 2 }}
          action={
            <Button color="inherit" size="small" onClick={() => void load()}>
              Try again
            </Button>
          }
        >
          Could not load your recent exports.
        </Alert>
      )}

      {recent.length > 0 && (
        <List aria-label="Recent account exports" sx={{ mt: 1 }}>
          {recent.map((entry) => (
            <ListItem
              key={entry.id}
              disableGutters
              sx={{ flexWrap: "wrap", gap: 1 }}
            >
              <ListItemText
                primary={`Asked for on ${formatDateTime(entry.createdAt)}`}
                secondary={statusLine(entry)}
                sx={{ flex: "1 1 240px", overflowWrap: "anywhere" }}
              />
              <Stack direction="row" spacing={1}>
                {entry.downloadReady && (
                  <Button
                    component="a"
                    href={downloadUrl(entry.id)}
                    download=""
                    size="small"
                    startIcon={<DownloadIcon />}
                    aria-label={`Download the export of ${formatDateTime(entry.createdAt)}`}
                    onClick={(event: React.MouseEvent) =>
                      download(event, entry)
                    }
                  >
                    Download
                  </Button>
                )}
                {isActive(entry) && (
                  <Button
                    color="error"
                    size="small"
                    onClick={() => void cancel(entry.id)}
                    disabled={cancelling === entry.id}
                  >
                    Cancel export
                  </Button>
                )}
              </Stack>
            </ListItem>
          ))}
        </List>
      )}
    </>
  );
}
