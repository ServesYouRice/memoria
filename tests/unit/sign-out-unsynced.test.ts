/**
 * IMP-161 — signing out of this browser deletes the device copies of
 * canvases, so edits not synced yet must not leave silently: the person is
 * told which canvases have them and can cancel, or discard deliberately.
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(async () => ({ error: null })),
  confirmDialog: vi.fn(async () => false),
  assign: vi.fn(),
}));

vi.mock("better-auth/react", () => ({
  createAuthClient: () => ({ signOut: mocks.signOut, useSession: vi.fn() }),
}));
vi.mock("@/stores/confirmStore", () => ({
  confirmDialog: mocks.confirmDialog,
}));

import { signOutAndRedirect } from "@/lib/auth-client";
import {
  claimOfflineCache,
  clearOfflineCache,
  openCanvasDocumentCache,
} from "@/lib/collaboration/sync/offline-store";

const bytes = (...values: number[]) => new Uint8Array(values);

beforeEach(async () => {
  vi.stubGlobal("caches", { delete: async () => true });
  vi.stubGlobal("window", { location: { assign: mocks.assign } });
  mocks.signOut.mockClear();
  mocks.confirmDialog.mockReset();
  mocks.assign.mockClear();
  await clearOfflineCache();
  await claimOfflineCache("user-a");
});

async function storeEdits(
  canvasId: string,
  canvasName: string,
  unsaved: number,
) {
  const cache = openCanvasDocumentCache("user-a", canvasId)!;
  await cache.append(bytes(1), {
    writable: true,
    unsavedChanges: unsaved,
    canvasName,
  });
  return cache;
}

describe("sign-out with unsynced edits (IMP-161)", () => {
  it("asks first, and cancelling keeps the session and the edits", async () => {
    const cache = await storeEdits("canvas-1", "Trip plan", 3);
    await storeEdits("canvas-2", "Synced", 0);
    mocks.confirmDialog.mockResolvedValue(false);

    expect(await signOutAndRedirect("/auth/login")).toBe(false);

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1);
    const [options] = mocks.confirmDialog.mock.calls[0] as unknown as [
      { message: string },
    ];
    expect(options.message).toContain("Trip plan");
    expect(options.message).not.toContain("Synced");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect((await cache.load())?.unsavedChanges).toBe(3);
  });

  it("discards only after the person chooses to", async () => {
    const cache = await storeEdits("canvas-1", "Trip plan", 1);
    mocks.confirmDialog.mockResolvedValue(true);

    expect(await signOutAndRedirect("/auth/login")).toBe(true);
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(await cache.load()).toBeNull();
    expect(mocks.assign).toHaveBeenCalledWith("/auth/login");
  });

  it("signs out without asking when everything is synced", async () => {
    await storeEdits("canvas-1", "Trip plan", 0);
    expect(await signOutAndRedirect("/")).toBe(true);
    expect(mocks.confirmDialog).not.toHaveBeenCalled();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
});
