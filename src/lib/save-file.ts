"use client";

import { toast } from "sonner";

/**
 * Saving a file to the person's own device.
 *
 * On an iPhone or iPad the system's share sheet is the way into the Files app,
 * and with it iCloud Drive: a website cannot write there itself, and an app on
 * the Home Screen has no good downloads of its own. Everywhere else a file is
 * downloaded as before. A Mac keeps its downloads too: its share menu cannot
 * save a file, and a download can go to any folder, iCloud Drive included.
 */

/** Larger files are downloaded: the sheet needs the whole file in memory. */
export const SHARE_SHEET_MAX_BYTES = 100 * 1024 * 1024;

const REVOKE_AFTER_MS = 40_000;

export type SaveOutcome =
  /** Handed to the sheet, and the person chose something there. */
  | "shared"
  /** The sheet was closed without choosing. */
  | "cancelled"
  /** The sheet needs a new tap; a message offers it. */
  | "waiting"
  | "downloaded";

/** Whether files go through the share sheet here: an iPhone or iPad that can share them. */
export function savesThroughShareSheet(): boolean {
  if (typeof navigator === "undefined") return false;
  const appleTouch =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    // An iPad says that it is a Mac; no Mac has a touch screen.
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return (
    appleTouch &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  );
}

function download(file: File) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Safari reads the address after the click; taken away at once, it saves nothing.
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}

async function share(file: File): Promise<SaveOutcome> {
  try {
    // The file alone: with a title or text beside it the sheet saves a second,
    // useless text file.
    await navigator.share({ files: [file] });
    return "shared";
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "AbortError") return "cancelled";
    // Safari opens the sheet only shortly after a tap. Preparing a file can
    // take longer, so the finished file waits for one more.
    if (name === "NotAllowedError") {
      toast.success("Your file is ready.", {
        duration: Infinity,
        closeButton: true,
        action: { label: "Save", onClick: () => void share(file) },
      });
      return "waiting";
    }
    download(file);
    return "downloaded";
  }
}

/** Saves a file that is already here. */
export async function saveFile(file: File): Promise<SaveOutcome> {
  if (savesThroughShareSheet() && navigator.canShare({ files: [file] })) {
    return share(file);
  }
  download(file);
  return "downloaded";
}

/**
 * Fetches one of this server's own files and saves it through the share sheet.
 * Only for where `savesThroughShareSheet()`: a plain link downloads better.
 */
export async function saveFromServer(
  url: string,
  filename: string,
  signal?: AbortSignal,
): Promise<SaveOutcome> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("The file could not be loaded");
  const blob = await response.blob();
  return saveFile(new File([blob], filename, { type: blob.type }));
}
