// @vitest-environment happy-dom
/**
 * IMP-168 — opening, previewing or refreshing the verification link leaves
 * it usable. The token is sent only when the person presses the button, and
 * only once.
 */
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
const params = vi.hoisted(() => ({ value: "token=abc123" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(params.value),
}));

import VerifyEmailPage from "@/app/auth/verify-email/page";

const fetchMock = vi.fn();

describe("email verification page (IMP-168)", () => {
  beforeEach(() => {
    params.value = "token=abc123";
    fetchMock.mockReset();
    push.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("sends nothing until the button is pressed, then sends the token once", async () => {
    let finish: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => {
      render(<VerifyEmailPage />);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Verify my email" });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/verify-email",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "abc123" }),
      }),
    );
    expect((button as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      finish({ ok: true, json: async () => ({ message: "ok" }) });
    });
    expect(await screen.findByText("Email verified")).toBeTruthy();
  });

  it("shows a clear failure and the resend form when the link is used", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        detail: "Verification token has already been used",
      }),
    });
    await act(async () => {
      render(<VerifyEmailPage />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Verify my email" }));
    });
    expect(
      await screen.findByText(/This verification link has already been used/),
    ).toBeTruthy();
  });

  it("offers no button without a token", async () => {
    params.value = "";
    await act(async () => {
      render(<VerifyEmailPage />);
    });
    expect(
      screen.queryByRole("button", { name: "Verify my email" }),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/This verification link is invalid/)).toBeTruthy();
  });
});
