/**
 * The stack the drills run on: the e2e Compose file (production image, two
 * sync replicas, worker, PostgreSQL, Redis, S3, mail capture) under its own
 * project name, so nothing here can reach another database.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDockerCommand, projectRoot } from "../lib/runtime.mjs";

export const PROJECT = "memoria-drill";
export const IMAGE = process.env["MEMORIA_E2E_IMAGE"] || "memoria:e2e";
/** Another image for the "new release" of the migration drill. */
export const NEXT_IMAGE = process.env["MEMORIA_DRILL_NEXT_IMAGE"] || IMAGE;
export const APP_URL = "http://127.0.0.1:3300";
export const APP_DIRECT_URL = "http://127.0.0.1:3302";
export const NEXT_APP_URL = "http://127.0.0.1:3303";
export const SYNC_URLS = ["http://127.0.0.1:3311", "http://127.0.0.1:3312"];
const OPERATIONS_TOKEN = "memoria-e2e-operations-token-0123456789abcdef";
const PASSWORD = "Correct-Horse-Battery-Staple-42!";
const docker = getDockerCommand();

/** The host's view of the stack, for the app modules the drills import. */
export const HOST_ENV: Record<string, string> = {
  MEMORIA_SKIP_ENV_FILE_LOAD: "true",
  DATABASE_URL:
    "postgresql://memoria_e2e:memoria-e2e-db-password@127.0.0.1:35432/memoria_e2e",
  AUTH_URL: APP_URL,
  AUTH_SECRET: "memoria-e2e-auth-secret-0123456789abcdef",
  REDIS_URL: "",
  UPLOAD_STORAGE: "s3",
  S3_BUCKET: "memoria-e2e",
  S3_REGION: "us-east-1",
  S3_ENDPOINT: "http://127.0.0.1:39000",
  S3_ACCESS_KEY_ID: "memoriae2e",
  S3_SECRET_ACCESS_KEY: "memoria-e2e-minio-password",
};

export const sleep = (ms: number) =>
  new Promise<void>((done) => setTimeout(done, ms));

interface RunOptions {
  allowFailure?: boolean;
  files?: string[];
}

export interface RunResult {
  status: number;
  /** Everything printed, for messages; `answer` is standard output alone. */
  output: string;
  answer: string;
}

/** Asynchronous, so that people keep working while the operator acts. */
export async function runDocker(
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const child = spawn(docker, args, {
    cwd: projectRoot,
    env: { ...process.env, MEMORIA_E2E_IMAGE: IMAGE },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let answer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk;
    answer += chunk;
  });
  child.stderr.on("data", (chunk: Buffer) => (output += chunk));
  const status = await new Promise<number>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => done(code ?? 1));
  });
  if (status !== 0 && !options.allowFailure)
    throw new Error(`docker ${args.join(" ")} failed:\n${output.slice(-4000)}`);
  return { status, output, answer };
}

export function compose(
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const files = options.files ?? [join(projectRoot, "docker-compose.e2e.yml")];
  return runDocker(
    [
      "compose",
      "--project-directory",
      projectRoot,
      "-p",
      PROJECT,
      ...files.flatMap((file) => ["-f", file]),
      ...args,
    ],
    options,
  );
}

interface ComposeService {
  image?: string;
  volumes?: unknown[];
  ports?: unknown[];
  depends_on?: unknown;
  [key: string]: unknown;
}

/**
 * The same Compose file plus services copied from it. `change` gets a copy of
 * the source service and returns the new one.
 */
export async function composeFileWith(
  additions: Record<
    string,
    { from: string; change: (service: ComposeService) => ComposeService }
  >,
): Promise<{ file: string; remove: () => void }> {
  const config = JSON.parse(
    (await compose(["config", "--format", "json"])).answer,
  ) as {
    services: Record<string, ComposeService>;
  };
  for (const [name, { from, change }] of Object.entries(additions))
    config.services[name] = change(structuredClone(config.services[from]!));
  const directory = mkdtempSync(join(tmpdir(), "memoria-drill-"));
  const file = join(directory, "compose.json");
  writeFileSync(file, JSON.stringify(config));
  return {
    file,
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

export async function containerId(service: string): Promise<string> {
  const { answer } = await compose(["ps", "-q", service]);
  return answer.trim().split("\n")[0]!;
}

/** Milliseconds until `check` first holds; throws after `timeoutMs`. */
export async function until(
  what: string,
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  intervalMs = 200,
): Promise<number> {
  const started = Date.now();
  for (;;) {
    if (await Promise.resolve(check()).catch(() => false))
      return Date.now() - started;
    if (Date.now() - started > timeoutMs)
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

export async function statusOf(url: string): Promise<number> {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${OPERATIONS_TOKEN}` },
      signal: AbortSignal.timeout(5_000),
    });
    await response.arrayBuffer();
    return response.status;
  } catch {
    return 0;
  }
}

export interface DrillUser {
  id: string;
  email: string;
  cookie: string;
}

/** A verified account, signed in over HTTP like a browser would be. */
export async function createUser(
  label: string,
  options: { signIn?: boolean; passwordHash?: string } = {},
): Promise<DrillUser> {
  const { prisma } = await import("@/lib/db");
  const { hashPassword } = await import("@/lib/auth/password");
  const { createCredentialAccount } = await import("@/lib/auth/credentials");
  const email = `drill-${label}-${randomUUID()}@example.com`;
  const user = await prisma.user.create({
    data: {
      email,
      name: label,
      emailVerified: true,
      emailVerifiedAt: new Date(),
    },
  });
  await createCredentialAccount(
    prisma,
    user.id,
    options.passwordHash ?? (await hashPassword(PASSWORD)),
  );
  if (options.signIn === false) return { id: user.id, email, cookie: "" };
  const response = await fetch(`${APP_URL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP_URL },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!response.ok)
    throw new Error(
      `Sign-in failed: ${response.status} ${await response.text()}`,
    );
  const cookie = response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { id: user.id, email, cookie };
}

/** An API call as this user; answers status 0 when no answer came. */
export async function api(
  user: DrillUser,
  method: string,
  path: string,
  body?: unknown,
  base = APP_URL,
): Promise<{
  status: number;
  json: Record<string, unknown>;
  /** The answer's Retry-After, in seconds. */
  retryAfter: number;
}> {
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: user.cookie,
        origin: APP_URL,
        "content-type": "application/json",
        "x-idempotency-key": randomUUID(),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Not every answer has a JSON body.
    }
    return {
      status: response.status,
      json,
      retryAfter: Number(response.headers.get("retry-after") ?? 0),
    };
  } catch {
    return { status: 0, json: {}, retryAfter: 0 };
  }
}

export function noteBody(canvasId: string, text: string, x = 0, y = 0) {
  return {
    canvasId,
    type: "NOTE",
    positionX: x,
    positionY: y,
    width: 200,
    height: 120,
    zIndex: 1,
    tags: [],
    content: {
      formatVersion: 1,
      document: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      },
    },
  };
}

export async function createCanvas(user: DrillUser, name: string) {
  const { status, json } = await api(user, "POST", "/api/v1/canvases", {
    name,
  });
  if (status !== 201) throw new Error(`Canvas not created: ${status}`);
  return json["id"] as string;
}

export function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0
  );
}

/** One line of a drill's result: what was measured and whether it holds. */
export interface Finding {
  measure: string;
  value: string;
  ok: boolean;
}
