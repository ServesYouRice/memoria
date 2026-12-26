"use client";

/**
 * IMP-042 — open the collaborative document of the canvas on screen for as
 * long as the board is mounted.
 *
 * IMP-045 — the session keeps a device copy for the signed-in user, so it
 * waits until it knows who that is (`useOfflineCacheOwner`). Without a
 * signed-in user it keeps no copy. A login that ends while the canvas is open
 * leaves the session and its copy as they are, until the same person signs in
 * again.
 *
 * @module features/canvas/hooks/use-canvas-document-session
 */

import { useEffect, useState } from "react";
import {
  CanvasDocumentSession,
  collaborationSyncUrl,
} from "@/lib/collaboration/sync/client-session";
import {
  openCanvasDocumentCache,
  pruneOfflineCache,
  rememberCanvasShell,
} from "@/lib/collaboration/sync/offline-store";
import { useOfflineCacheOwner } from "@/features/canvas/hooks/use-offline-cache-owner";

export function useCanvasDocumentSession(
  canvasId: string,
  options: { enabled?: boolean } = {},
): CanvasDocumentSession | null {
  const { enabled = true } = options;
  const owner = useOfflineCacheOwner();
  const [session, setSession] = useState<CanvasDocumentSession | null>(null);

  // A login that ended keeps the canvas open as that person's, with the edits
  // the server has not stored; only another person's sign-in replaces it.
  const [lastUserId, setLastUserId] = useState<string | null>(null);
  if (owner?.userId && owner.userId !== lastUserId) setLastUserId(owner.userId);
  const ownerId = owner?.userId ?? lastUserId;
  const ownerKnown = owner !== undefined;
  const ownerConfirmed = Boolean(owner?.confirmed && owner.userId);
  const loginId = owner?.loginId;

  useEffect(() => {
    if (!enabled || !canvasId || !ownerKnown) return;
    const opened = new CanvasDocumentSession({
      canvasId,
      url: collaborationSyncUrl(window.location),
      cache: ownerId ? openCanvasDocumentCache(ownerId, canvasId) : null,
    });
    setSession(opened);
    return () => {
      opened.destroy();
      setSession((current) => (current === opened ? null : current));
    };
  }, [canvasId, enabled, ownerId, ownerKnown]);

  useEffect(() => {
    // Signed in again as the same person, for example in another tab.
    if (loginId) session?.reconnect();
  }, [loginId, session]);

  useEffect(() => {
    // Online and signed in: refresh this page's offline shell and keep the
    // number of device copies bounded.
    if (!enabled || !canvasId || !ownerId || !ownerConfirmed) return;
    void rememberCanvasShell(window.location.pathname).catch(() => {});
    void pruneOfflineCache({ keep: canvasId }).catch(() => {});
  }, [canvasId, enabled, ownerConfirmed, ownerId]);

  return session;
}
