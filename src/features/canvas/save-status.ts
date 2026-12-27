/**
 * The canvas header's save status: what the collaborative document reports
 * (IMP-042), including edits kept on this device while offline (IMP-045),
 * and the words the header shows for each status.
 *
 * @module features/canvas/save-status
 */

import type { AutosaveStatus } from "@/lib/autosave/serialized-delta-queue";
import type { CanvasDocumentSnapshot } from "@/lib/collaboration/sync/client-session";

type DocumentSaveState = Pick<
  CanvasDocumentSnapshot,
  | "ready"
  | "forbidden"
  | "connected"
  | "restored"
  | "localChanges"
  | "pendingChanges"
  | "unsavedChanges"
>;

/**
 * Offline while the document shows edits or the device copy; saving until
 * the server has stored every local edit; saved after that. Nothing before
 * the document renders, or once the canvas fell back to the HTTP API.
 */
export function documentSaveStatus(
  state: DocumentSaveState,
): AutosaveStatus | undefined {
  if (!state.ready || state.forbidden) return undefined;
  const edited = state.localChanges || state.unsavedChanges > 0;
  if (!state.connected && (edited || state.restored)) return "offline/retrying";
  if (!edited) return undefined;
  return state.pendingChanges === 0 && state.unsavedChanges === 0
    ? "saved"
    : "saving";
}

/** Why edits do not sync, when waiting for the network does not help. */
export type SyncProblem =
  "signedOut" | "tooLarge" | "undoneRefused" | "undoneAccess";

export function documentSyncProblem(
  state: Pick<
    CanvasDocumentSnapshot,
    "forbidden" | "signedOut" | "sendBlocked" | "discardedChanges"
  >,
): SyncProblem | null {
  if (state.forbidden) return null;
  if (state.signedOut) return "signedOut";
  if (state.discardedChanges === "refused") return "undoneRefused";
  if (state.discardedChanges === "access") return "undoneAccess";
  return state.sendBlocked ? "tooLarge" : null;
}

/** What the header shows for a problem: a short name, and the next step. */
export function describeSyncProblem(
  problem: SyncProblem,
  {
    unsavedChanges,
    deviceCopyFailed = false,
  }: { unsavedChanges: number; deviceCopyFailed?: boolean },
): { label: string; message: string } {
  switch (problem) {
    case "signedOut": {
      const label = "Signed out";
      if (unsavedChanges === 0)
        return {
          label,
          message: "You are signed out. Sign in again to keep editing.",
        };
      const one = unsavedChanges === 1;
      const changes = one ? "1 change is" : `${unsavedChanges} changes are`;
      return {
        label,
        message: deviceCopyFailed
          ? `You are signed out. ${changes} held only in this tab. Keep it open, sign in with the same account in a new tab, then come back here.`
          : `You are signed out. ${changes} kept on this device and will sync when you sign in again with the same account.`,
      };
    }
    case "tooLarge":
      return {
        label: "Change too large",
        message: deviceCopyFailed
          ? "Your latest changes are too large to sync and are held only in this tab, so keep it open. Shorten or delete the largest item you added; syncing then goes on by itself."
          : "Your latest changes are too large to sync. They are kept on this device. Shorten or delete the largest item you added; syncing then goes on by itself.",
      };
    case "undoneRefused":
      return {
        label: "Change undone",
        message:
          "A change could not be saved and was undone. The canvas shows the latest saved state: look at what you edited last, and make the change again if you still need it.",
      };
    case "undoneAccess":
      return {
        label: "Change undone",
        message:
          "You can no longer edit this canvas, so changes that were not saved yet were undone. Ask the owner if you still need to edit it.",
      };
  }
}

const LABELS = {
  saving: "Saving…",
  saved: "Saved",
  "offline/retrying": "Offline · retrying",
  conflict: "Conflict",
  failed: "Not saved",
} satisfies Record<AutosaveStatus, string>;

const TOOLTIPS = {
  saving: "Changes are being saved",
  saved: "Changes saved",
  "offline/retrying": "Offline; changes will retry",
  conflict: "This change conflicts with a newer server version",
  failed: "Changes were not saved",
} satisfies Record<AutosaveStatus, string>;

export interface SaveStatusDetails {
  /**
   * Set when the offline status comes from the document: the number of
   * edits the server has not stored.
   */
  offlineChanges?: number;
  /**
   * The copy kept on this device could not be written
   * (`CanvasDocumentSnapshot.deviceCopyFailed`): those edits are held only
   * in this tab.
   */
  deviceCopyFailed?: boolean;
}

export function describeSaveStatus(
  status: AutosaveStatus,
  { offlineChanges, deviceCopyFailed = false }: SaveStatusDetails = {},
): { label: string; tooltip: string } {
  if (status !== "offline/retrying" || offlineChanges === undefined)
    return { label: LABELS[status], tooltip: TOOLTIPS[status] };
  if (offlineChanges === 0)
    return {
      label: "Offline",
      tooltip: deviceCopyFailed
        ? "Offline. Changes you make cannot be stored on this device and are held only in this tab until you reconnect."
        : "Offline. Showing the copy kept on this device; changes you make are kept here and sync when you reconnect.",
    };
  const plural = offlineChanges !== 1;
  return {
    label: `Offline · ${offlineChanges} unsaved ${plural ? "changes" : "change"}`,
    tooltip: deviceCopyFailed
      ? `Offline. ${offlineChanges} ${plural ? "changes" : "change"} could not be stored on this device and ${plural ? "are" : "is"} held only in this tab until you reconnect. Keep this tab open.`
      : `Offline. ${offlineChanges} ${plural ? "changes are" : "change is"} kept on this device and will sync when you reconnect.`,
  };
}
