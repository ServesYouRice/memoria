/**
 * Browser-side Better Auth client (IMP-041).
 *
 * Sessions live in httpOnly cookies; this client only calls the same-origin
 * `/api/auth/*` endpoints that `src/lib/auth/server.ts` allows.
 */

import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";
import {
  clearOfflineCache,
  listUnsyncedCanvases,
} from "@/lib/collaboration/sync/offline-store";
import { confirmDialog } from "@/stores/confirmStore";

export const authClient = createAuthClient({
  plugins: [twoFactorClient(), passkeyClient()],
});

export const { useSession } = authClient;

/**
 * Before device copies are deleted, say which canvases hold edits not synced
 * yet and let the person keep them (IMP-161). True when there is nothing to
 * lose or the person chose to discard it.
 */
export async function confirmDiscardUnsynced(action: string): Promise<boolean> {
  let names: string[] | null;
  try {
    names = await listUnsyncedCanvases();
  } catch {
    names = null;
  }
  if (names && names.length === 0) return true;
  const listed =
    names === null
      ? "Memoria could not check this device for edits that are not synced yet."
      : `Edits on ${names.length === 1 ? "this canvas are" : `these ${names.length} canvases are`} not synced yet: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", and more" : ""}.`;
  return confirmDialog({
    title: "Discard unsynced edits?",
    message: `${listed} ${action} deletes them from this device. To keep them, cancel, open those canvases while online and wait until they show as saved.`,
    confirmText: "Discard and continue",
    cancelText: "Cancel",
    destructive: true,
  });
}

/**
 * Sign out of this browser, then do a full navigation to `destination`.
 * `navigateOnError` is for callers whose server-side sessions are already
 * gone (account deletion), where a failed cookie clear must not strand them.
 * Unless `discardUnsynced` says the person already chose, unsynced edits are
 * confirmed first; false means they cancelled and nothing changed.
 */
export async function signOutAndRedirect(
  destination = "/",
  options: { navigateOnError?: boolean; discardUnsynced?: boolean } = {},
): Promise<boolean> {
  if (
    !options.discardUnsynced &&
    !(await confirmDiscardUnsynced("Signing out"))
  )
    return false;
  const { error } = await authClient.signOut().catch((cause: unknown) => ({
    error: { message: cause instanceof Error ? cause.message : undefined },
  }));
  if (error && !options.navigateOnError) {
    throw new Error(error.message || "Sign out failed");
  }
  // IMP-045: the canvases kept on this device for offline use leave with
  // the user; unsynced edits only after the confirmation above.
  await clearOfflineCache().catch(() => {});
  window.location.assign(destination);
  return true;
}
