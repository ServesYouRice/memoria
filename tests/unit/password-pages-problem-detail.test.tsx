// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams("token=reset-token"),
}));

import ResetPasswordPage from "@/app/auth/reset-password/page";
import ForgotPasswordPage from "@/app/auth/forgot-password/page";

function problem(body: Record<string, unknown>, status = 400) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  push.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function submitReset() {
  render(<ResetPasswordPage />);
  fireEvent.change(await screen.findByLabelText(/^new password/i), {
    target: { value: "correct horse battery" },
  });
  fireEvent.click(screen.getByRole("button", { name: /save new password/i }));
}

async function submitForgot() {
  render(<ForgotPasswordPage />);
  fireEvent.change(screen.getByLabelText(/email/i), {
    target: { value: "person@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: /send/i }));
}

describe("password page feedback", () => {
  it("announces the same generic recovery result in the existing live region", async () => {
    // Even an unexpected success body must not reveal account existence.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: "Account found" })),
    );
    render(<ForgotPasswordPage />);
    const liveRegion = screen.getByRole("alert");
    expect(liveRegion.textContent).toBe("");
    expect(liveRegion.getAttribute("aria-atomic")).toBe("true");
    fireEvent.change(screen.getByLabelText(/email/i), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    await waitFor(() => {
      expect(liveRegion.textContent).toContain(
        "If an account exists with this email, you will receive password reset instructions.",
      );
    });
    expect(screen.getByRole("alert")).toBe(liveRegion);
    expect(screen.queryByText("Account found")).toBeNull();
    expect(screen.queryByRole("button", { name: /send/i })).toBeNull();
  });

  it("announces reset success in the existing live region before redirecting", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(new Response("{}"));
    render(<ResetPasswordPage />);
    const liveRegion = screen.getByRole("alert");
    expect(liveRegion.textContent).toBe("");
    fireEvent.change(screen.getByLabelText(/^new password/i), {
      target: { value: "correct horse battery" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save new password/i }));
    await vi.advanceTimersByTimeAsync(0);
    expect(liveRegion.textContent).toContain("Password reset successful!");
    expect(screen.getByRole("alert")).toBe(liveRegion);
    expect(liveRegion.getAttribute("aria-atomic")).toBe("true");
    expect(push).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(push).toHaveBeenCalledWith("/auth/login");
  });

  it("reset page shows the problem detail", async () => {
    fetchMock.mockResolvedValue(
      problem({
        title: "Bad Request",
        status: 400,
        detail: "Reset token has expired",
      }),
    );
    await submitReset();
    expect(await screen.findByText("Reset token has expired")).toBeTruthy();
  });

  it("reset page falls back to the title, then the generic text", async () => {
    fetchMock.mockResolvedValue(
      problem({ title: "Too Many Requests", status: 429 }, 429),
    );
    await submitReset();
    expect(await screen.findByText("Too Many Requests")).toBeTruthy();
  });

  it("reset page shows the generic text for a non-JSON body", async () => {
    fetchMock.mockResolvedValue(
      new Response("<html>bad gateway</html>", { status: 502 }),
    );
    await submitReset();
    expect(await screen.findByText("Failed to reset password")).toBeTruthy();
  });

  it("forgot page shows the problem detail", async () => {
    fetchMock.mockResolvedValue(
      problem(
        {
          title: "Too Many Requests",
          status: 429,
          detail: "Try again in a minute",
        },
        429,
      ),
    );
    await submitForgot();
    expect(await screen.findByText("Try again in a minute")).toBeTruthy();
  });

  it("forgot page shows the generic text for a non-JSON body", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 500 }));
    await submitForgot();
    expect(await screen.findByText("Failed to send reset email")).toBeTruthy();
  });
});
