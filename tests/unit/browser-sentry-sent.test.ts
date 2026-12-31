// @vitest-environment happy-dom
/**
 * IMP-179 — what the browser's error reporting really sends.
 *
 * The other telemetry tests check the options handed to the SDK. This one
 * builds `sentry.client.config.ts` with the real SDK's browser build, points
 * it at a collector on this machine, uses pages the way a person does and
 * reads every byte that arrives: errors, traces and the session replay.
 *
 * The DOM is happy-dom, not a browser: layout, web vitals and long tasks are
 * not exercised here.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { initBrowserSentry as InitBrowserSentry } from "../../sentry.client.config";

interface SentryClient {
  captureException(error: unknown): void;
  close(timeout: number): Promise<boolean>;
  getReplay(): { flush(): Promise<void> } | undefined;
}
interface Bundle {
  initBrowserSentry: typeof InitBrowserSentry;
  Sentry: SentryClient;
}

/** Each stands for something a report must never carry. */
const SECRETS = {
  resetToken: "RESET-7f3a",
  shareToken: "SHARE-91bc",
  shareQuery: "INVITE-22de",
  embedToken: "EMBED-5e0f",
  fileSignature: "SIGNATURE-c4d1",
  fileName: "scan-of-passport",
  noteText: "meeting notes nobody else may read",
  noteTitle: "Severance plan",
  password: "Correct-Horse-Battery",
  searchWords: "my-diagnosis",
};

let bundleDir: string;
let bundleSource: string;
let collector: Server;
let received: string[] = [];

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "memoria-browser-sentry-"));
  const entry = join(bundleDir, "entry.ts");
  writeFileSync(
    entry,
    `export { initBrowserSentry } from ${JSON.stringify(resolve("sentry.client.config.ts"))};
     export * as Sentry from "@sentry/nextjs";`,
  );
  await build({
    configFile: false,
    publicDir: false,
    logLevel: "error",
    root: resolve("."),
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env": "{}",
      "process.turbopack": "undefined",
    },
    resolve: {
      alias: {
        "@": resolve("src"),
        // The build a browser gets; Node would resolve the server's.
        "@sentry/nextjs": resolve(
          "node_modules/@sentry/nextjs/build/esm/index.client.js",
        ),
        "next/router": resolve("node_modules/next/router.js"),
      },
    },
    build: {
      outDir: join(bundleDir, "out"),
      minify: false,
      lib: {
        entry,
        formats: ["iife"],
        name: "bundle",
        fileName: () => "bundle.js",
      },
    },
  });
  bundleSource = readFileSync(join(bundleDir, "out", "bundle.js"), "utf8");

  collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method === "POST")
        received.push(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type,sentry-trace,baggage",
      });
      response.end("{}");
    });
  });
  await new Promise<void>((done) => collector.listen(0, "127.0.0.1", done));
}, 60_000);

afterAll(async () => {
  await new Promise((done) => collector?.close(done));
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

/**
 * A fresh copy of the SDK, as a page load gets. A browser has no `process`;
 * with Node's in sight the SDK would leave the replay out.
 */
function loadBundle(): Bundle {
  return new Function("process", `${bundleSource};return bundle;`)() as Bundle;
}

function openPage(path: string, title: string, html: string) {
  (
    window as unknown as { happyDOM: { setURL(url: string): void } }
  ).happyDOM.setURL(`http://memoria.example${path}`);
  document.title = title;
  document.body.innerHTML = html;
}

function click(selector: string) {
  const element = document.querySelector(selector)!;
  element.addEventListener("click", (event) => event.preventDefault());
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
}

/** Sign in, open a shared page, preview a file, edit a note, then fail. */
async function usePages(options: { replay: boolean }) {
  received = [];
  const origin = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  // Every sampling decision says yes, so traces and replays are always sent.
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  sessionStorage.clear();
  // The replay's recorder extends this on start; happy-dom leaves it out.
  vi.stubGlobal("DOMTokenList", document.body.classList.constructor);

  openPage(
    `/auth/reset-password?token=${SECRETS.resetToken}#${SECRETS.resetToken}`,
    "Reset password",
    `<form><input type="password" name="password" value="${SECRETS.password}">
     <button type="submit">Save</button></form>`,
  );
  const { initBrowserSentry, Sentry } = loadBundle();
  initBrowserSentry({
    dsn: `http://public@127.0.0.1:${(collector.address() as AddressInfo).port}/1`,
    release: "test-release",
    replay: options.replay,
  });
  click("button");

  history.pushState(
    {},
    "",
    `/share/${SECRETS.shareToken}?invite=${SECRETS.shareQuery}`,
  );
  document.title = SECRETS.noteTitle;
  document.body.innerHTML = `
    <main>
      <article aria-label="${SECRETS.noteTitle}"><p>${SECRETS.noteText}</p></article>
      <a id="copy" href="/share/${SECRETS.shareToken}?invite=${SECRETS.shareQuery}"
         title="${SECRETS.noteTitle}">Copy link</a>
      <a id="file" download="${SECRETS.fileName}.pdf"
         href="https://files.example/u/1.pdf?X-Amz-Signature=${SECRETS.fileSignature}">
        <img alt="${SECRETS.fileName}" src="https://files.example/u/1.png?X-Amz-Signature=${SECRETS.fileSignature}">
      </a>
      <textarea id="note" name="note">${SECRETS.noteText}</textarea>
      <iframe title="embed" src="/embed/${SECRETS.embedToken}"></iframe>
    </main>`;
  click("#copy");
  click("#file img");
  const note = document.querySelector<HTMLTextAreaElement>("#note")!;
  note.value = `${SECRETS.noteText}!`;
  note.dispatchEvent(new Event("input", { bubbles: true }));
  console.warn("could not save", SECRETS.noteText);

  await fetch(
    `${origin}/api/v1/share/${SECRETS.shareToken}/items?q=${SECRETS.searchWords}`,
  );
  await fetch(`${origin}/files/1.png?X-Amz-Signature=${SECRETS.fileSignature}`);
  // Give the replay's DOM observer its turn.
  await new Promise((done) => setTimeout(done, 100));

  Sentry.captureException(
    new Error(
      `Request to ${origin}/api/v1/share/${SECRETS.shareToken}?q=${SECRETS.searchWords} failed`,
    ),
  );
  let parseError: unknown;
  try {
    JSON.parse(SECRETS.noteText);
  } catch (error) {
    parseError = error;
  }
  Sentry.captureException(parseError);
  Sentry.captureException(
    new RangeError(
      `Invalid content for node paragraph: <"${SECRETS.noteText}">`,
    ),
  );

  if (options.replay) {
    // The SDK sends no replay shorter than five seconds.
    await new Promise((done) => setTimeout(done, 5_100));
    await Sentry.getReplay()!.flush();
  }
  // The page-load trace ends after a second without activity.
  await vi.waitFor(() => expect(itemTypes()).toContain("span"), {
    timeout: 8_000,
    interval: 100,
  });
  await Sentry.close(2_000);
  random.mockRestore();
}

/** What an envelope holds, by its own item headers. */
function itemTypes(): string[] {
  return received.flatMap((body) =>
    body.split("\n").flatMap((line) => {
      const match = /^\{"type":"([a-z_]+)"/.exec(line);
      return match ? [match[1]!] : [];
    }),
  );
}

function expectNoSecrets() {
  const everything = received.join("\n");
  const found = Object.entries(SECRETS)
    .filter(([, secret]) => everything.includes(secret))
    .map(([name]) => name);
  expect(found).toEqual([]);
}

describe("what browser reports send (IMP-179)", () => {
  it("sends errors and traces without tokens, file names or note text", async () => {
    await usePages({ replay: false });
    expectNoSecrets();

    const types = itemTypes();
    expect(types.filter((type) => type === "event")).toHaveLength(3);
    expect(types).not.toContain("replay_event");
    expect(types).not.toContain("replay_recording");

    // Still useful: where it happened, what failed and what was clicked.
    const everything = received.join("\n");
    expect(everything).toContain("/api/v1/share/[token]");
    expect(everything).toContain("is not valid JSON");
    expect(everything).toContain("Invalid content for node paragraph");
    expect(everything).toContain("a#copy");
    expect(everything).toContain('"release":"test-release"');
    // Sentry must not fill in the sender's address either.
    expect(everything).not.toContain('"infer_ip":"auto"');
  }, 30_000);

  it("sends a session replay without them too", async () => {
    await usePages({ replay: true });
    expectNoSecrets();

    const types = itemTypes();
    expect(types).toContain("replay_event");
    expect(types).toContain("replay_recording");
    // The page's structure is there, its text is masked.
    const everything = received.join("\n");
    expect(everything).toContain('"tagName":"textarea"');
    expect(everything).toContain("***");
    expect(everything).toContain("/share/[token]");
  }, 30_000);
});
