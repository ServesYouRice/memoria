// @vitest-environment happy-dom
/** Saving a file: the share sheet on an iPhone or iPad, a download elsewhere. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import {
  saveFile,
  saveFromServer,
  savesThroughShareSheet,
} from "@/lib/save-file";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15";
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 16) Chrome/142.0 Mobile";

const share = vi.fn();
const canShare = vi.fn();

function device(
  userAgent: string,
  { touch = 0, files = true }: { touch?: number; files?: boolean } = {},
) {
  vi.stubGlobal("navigator", {
    userAgent,
    maxTouchPoints: touch,
    ...(files ? { share, canShare } : {}),
  });
}

const file = () => new File(["{}"], "board.json", { type: "application/json" });
const failWith = (name: string) =>
  Object.assign(new Error("share failed"), { name });

let clicked: string[];

beforeEach(() => {
  share.mockReset().mockResolvedValue(undefined);
  canShare.mockReset().mockReturnValue(true);
  toast.success.mockReset();
  clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push(this.download);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("where files go through the share sheet", () => {
  it.each([
    ["an iPhone", IPHONE, { touch: 5 }, true],
    ["an iPad, which says that it is a Mac", MAC, { touch: 5 }, true],
    ["a Mac", MAC, { touch: 0 }, false],
    ["an Android phone", ANDROID, { touch: 5 }, false],
    ["an iPhone that cannot share", IPHONE, { touch: 5, files: false }, false],
  ] as const)("%s", (_name, userAgent, options, expected) => {
    device(userAgent, options);
    expect(savesThroughShareSheet()).toBe(expected);
  });
});

describe("saving a file", () => {
  it("hands the file alone to the sheet on an iPhone", async () => {
    device(IPHONE, { touch: 5 });
    const saved = file();
    expect(await saveFile(saved)).toBe("shared");
    expect(share).toHaveBeenCalledWith({ files: [saved] });
    expect(clicked).toEqual([]);
  });

  it("downloads on other devices", async () => {
    device(MAC);
    expect(await saveFile(file())).toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(clicked).toEqual(["board.json"]);
  });

  it("downloads when the sheet does not take this kind of file", async () => {
    device(IPHONE, { touch: 5 });
    canShare.mockReturnValue(false);
    expect(await saveFile(file())).toBe("downloaded");
    expect(clicked).toEqual(["board.json"]);
  });

  it("saves nothing when the person closes the sheet", async () => {
    device(IPHONE, { touch: 5 });
    share.mockRejectedValue(failWith("AbortError"));
    expect(await saveFile(file())).toBe("cancelled");
    expect(clicked).toEqual([]);
  });

  it("offers the finished file again when the tap was too long ago", async () => {
    device(IPHONE, { touch: 5 });
    share.mockRejectedValueOnce(failWith("NotAllowedError"));
    const saved = file();
    expect(await saveFile(saved)).toBe("waiting");
    expect(clicked).toEqual([]);

    const [, options] = toast.success.mock.calls[0];
    expect(options.action.label).toBe("Save");
    options.action.onClick();
    expect(share).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenLastCalledWith({ files: [saved] });
  });

  it("falls back to a download when the sheet fails", async () => {
    device(IPHONE, { touch: 5 });
    share.mockRejectedValue(failWith("DataError"));
    expect(await saveFile(file())).toBe("downloaded");
    expect(clicked).toEqual(["board.json"]);
  });
});

describe("saving a file of this server", () => {
  it("loads it and hands it over under its name", async () => {
    device(IPHONE, { touch: 5 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("%PDF", { status: 200 })),
    );
    expect(await saveFromServer("/api/file", "paper.pdf")).toBe("shared");
    expect(share.mock.calls[0][0].files[0].name).toBe("paper.pdf");
  });

  it("saves no error page", async () => {
    device(IPHONE, { touch: 5 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 410 })),
    );
    await expect(saveFromServer("/api/file", "paper.pdf")).rejects.toThrow();
    expect(share).not.toHaveBeenCalled();
  });
});
