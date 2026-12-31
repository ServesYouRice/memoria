/**
 * A very large account export while password mails are waiting.
 *
 * An account just under the hosted size limit is exported, together with
 * three smaller ones so that every worker slot is asked for, while people ask
 * for password resets. Must hold: the worker's memory stays bounded, no
 * database transaction stays open for long, and a reset mail is not held up
 * by the export.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getDockerCommand } from "../lib/runtime.mjs";
import {
  APP_URL,
  api,
  containerId,
  createCanvas,
  createUser,
  percentile,
  sleep,
  until,
  type DrillUser,
  type Finding,
} from "./stack";

const CAPTURE_URL = "http://127.0.0.1:38025";
const CAPTURE_TOKEN = "memoria-e2e-email-capture-token";
const MIB = 1024 * 1024;
/** Saved versions of 5 MiB each; with the files just under 384 MiB. */
const LARGE_VERSIONS = 62;
const LARGE_FILES = 30;
const SMALL_VERSIONS = 8;
/** Idle it needs about 190 MiB. More than this means it holds the archive. */
const WORKER_LIMIT_MIB = 768;
const MAIL_LIMIT_MS = 10_000;
const TRANSACTION_LIMIT_S = 30;

async function fillAccount(user: DrillUser, versions: number, files: number) {
  const { prisma } = await import("@/lib/db");
  const { writePrivateUploadObject } =
    await import("@/lib/uploads/private-storage");
  const canvasId = await createCanvas(user, "Export drill");
  for (let index = 0; index < versions; index += 1) {
    // Built in the database: 2,000 notes of about 2.5 KB each.
    await prisma.$executeRaw`
      INSERT INTO "CanvasVersion" ("id", "canvasId", "name", "snapshot")
      SELECT ${randomUUID()}, ${canvasId}, ${`Version ${index}`},
        jsonb_build_object('items', jsonb_agg(jsonb_build_object(
          'id', n, 'text', (
            SELECT string_agg(md5(n::text || ':' || ${index}::text || ':' || m::text), ' ')
            FROM generate_series(1, 78) AS m))))
      FROM generate_series(1, 2000) AS n`;
  }
  for (let index = 0; index < files; index += 1) {
    const storageKey = `uploads/${user.id}/${randomUUID()}.pdf`;
    const bytes = randomBytes(MIB);
    await writePrivateUploadObject("s3", storageKey, bytes, "application/pdf");
    await prisma.uploadAsset.create({
      data: {
        userId: user.id,
        canvasId,
        storageMode: "s3",
        storageKey,
        filename: `file-${index}.pdf`,
        mimeType: "application/pdf",
        size: bytes.length,
        status: "ACTIVE",
      },
    });
  }
}

interface Load {
  memoryMib: number;
  /** Share of one processor. */
  cpu: number;
}

/**
 * Follows containers through `docker stats`, which reports once a second and
 * leaves the page cache out. `peaks()` answers the highest since `reset()`.
 */
function watchLoad(ids: string[]) {
  let highest = new Map<string, Load>();
  const child = spawn(getDockerCommand(), [
    "stats",
    "--format",
    "{{.ID}} {{.CPUPerc}} {{.MemUsage}}",
    ...ids,
  ]);
  const unit = { K: 1 / 1024, M: 1, G: 1024 };
  child.stdout.on("data", (chunk: Buffer) => {
    const lines = chunk
      .toString()
      .matchAll(/([0-9a-f]{12}) ([\d.]+)% ([\d.]+)([KMG])iB/g);
    for (const [, id, cpu, amount, size] of lines) {
      const before = highest.get(id!) ?? { memoryMib: 0, cpu: 0 };
      highest.set(id!, {
        memoryMib: Math.max(
          before.memoryMib,
          Number(amount) * unit[size as keyof typeof unit],
        ),
        cpu: Math.max(before.cpu, Number(cpu)),
      });
    }
  });
  return {
    reset: () => {
      highest = new Map();
    },
    peak: (id: string): Load =>
      highest.get(id.slice(0, 12)) ?? { memoryMib: 0, cpu: 0 },
    stop: () => child.kill(),
  };
}

export async function exportDrill(): Promise<Finding[]> {
  const { prisma } = await import("@/lib/db");
  const { hashPassword } = await import("@/lib/auth/password");
  const passwordHash = await hashPassword("Correct-Horse-Battery-Staple-42!");
  const large = await createUser("export-large");
  const small = await Promise.all(
    [1, 2, 3].map((n) => createUser(`export-small-${n}`)),
  );
  await fillAccount(large, LARGE_VERSIONS, LARGE_FILES);
  for (const user of small) await fillAccount(user, SMALL_VERSIONS, 2);
  await prisma.$executeRawUnsafe('ANALYZE "CanvasVersion"');

  const sent = new Map<string, number>();
  const askForReset = async () => {
    const user = await createUser("reset", { signIn: false, passwordHash });
    const at = Date.now();
    const response = await fetch(`${APP_URL}/api/v1/auth/forgot-password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_URL },
      body: JSON.stringify({ email: user.email }),
    });
    if (!response.ok) throw new Error(`Reset refused: ${response.status}`);
    sent.set(user.email, at);
  };
  const delays = async (emails: string[]) => {
    const found = new Map<string, number>();
    await until(
      "the reset mails",
      async () => {
        for (const email of emails) {
          if (found.has(email)) continue;
          const response = await fetch(
            `${CAPTURE_URL}/messages?to=${encodeURIComponent(email)}`,
            { headers: { "x-e2e-token": CAPTURE_TOKEN } },
          );
          const { messages } = (await response.json()) as {
            messages: Array<{ receivedAt: string }>;
          };
          if (messages[0])
            found.set(
              email,
              Date.parse(messages[0].receivedAt) - sent.get(email)!,
            );
        }
        return found.size === emails.length;
      },
      120_000,
      500,
    );
    return [...found.values()];
  };

  for (let index = 0; index < 10; index += 1) {
    await askForReset();
    await sleep(500);
  }
  const quiet = await delays([...sent.keys()]);
  const worker = await containerId("outbox-worker");
  const postgres = await containerId("postgres");
  const load = watchLoad([worker, postgres]);
  await sleep(5_000);
  const idleWorker = load.peak(worker);
  const idleDatabase = load.peak(postgres);
  load.reset();
  sent.clear();

  const started = Date.now();
  const requests: string[] = [];
  for (const user of [large, ...small]) {
    const { status, json } = await api(
      user,
      "POST",
      "/api/v1/users/account/exports",
      {},
    );
    if (status !== 202 && status !== 201 && status !== 200)
      throw new Error(`Export refused: ${status} ${JSON.stringify(json)}`);
    requests.push(user.id);
  }
  const states = () =>
    prisma.accountExport.findMany({
      where: { userId: { in: requests } },
      select: { userId: true, status: true, completedAt: true },
    });
  const unfinished = async () =>
    (await states()).some((row) => ["QUEUED", "RUNNING"].includes(row.status));

  let running = true;
  let longestTransaction = 0;
  let mostConnections = 0;
  const sampling = (async () => {
    while (running) {
      const [row] = await prisma.$queryRaw<
        Array<{ longest: number | null; connections: number }>
      >`
        SELECT EXTRACT(EPOCH FROM MAX(clock_timestamp() - xact_start))::float8 AS longest,
               COUNT(*)::int AS connections
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`;
      longestTransaction = Math.max(longestTransaction, row?.longest ?? 0);
      mostConnections = Math.max(mostConnections, row?.connections ?? 0);
      await sleep(250);
    }
  })();
  // Forty people at once, then one a second until the exports are done.
  await Promise.all(Array.from({ length: 40 }, askForReset));
  while ((await unfinished()) && Date.now() - started < 15 * 60_000) {
    await askForReset();
    await sleep(1_000);
  }
  const busy = await delays([...sent.keys()]);
  running = false;
  await sampling;
  const workerPeak = load.peak(worker);
  const databasePeak = load.peak(postgres);
  load.stop();

  const findings: Finding[] = [];
  const rows = await states();
  const seconds = (row?: { completedAt: Date | null }) =>
    row?.completedAt
      ? `${((row.completedAt.getTime() - started) / 1000).toFixed(0)} s`
      : "not finished";
  const largeRow = rows.find((row) => row.userId === large.id);
  findings.push({
    measure: "Exports finished (large one)",
    value: `${rows.filter((row) => row.status === "COMPLETED").length} of 4 (${seconds(largeRow)})`,
    ok: rows.every((row) => row.status === "COMPLETED"),
  });

  const list = await api(large, "GET", "/api/v1/users/account/exports");
  const [entry] = list.json["exports"] as Array<Record<string, unknown>>;
  const download = await fetch(
    `${APP_URL}/api/v1/users/account/exports/${String(entry!["id"])}/download`,
    { headers: { cookie: large.cookie } },
  );
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of download.body as unknown as AsyncIterable<Uint8Array>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  const matches =
    hash.digest("hex") === download.headers.get("x-content-sha256");
  findings.push({
    measure: "The large archive downloads whole",
    value: `${(bytes / MIB).toFixed(0)} MiB compressed, checksum ${matches ? "matches" : "differs"}`,
    ok: download.status === 200 && matches,
  });
  findings.push({
    measure: "Worker memory, idle and peak",
    value: `${idleWorker.memoryMib.toFixed(0)} and ${workerPeak.memoryMib.toFixed(0)} MiB`,
    ok: workerPeak.memoryMib > 0 && workerPeak.memoryMib <= WORKER_LIMIT_MIB,
  });
  findings.push({
    measure: "PostgreSQL memory, idle and peak",
    value: `${idleDatabase.memoryMib.toFixed(0)} and ${databasePeak.memoryMib.toFixed(0)} MiB, at most ${(databasePeak.cpu / 100).toFixed(1)} processors and ${mostConnections} connections`,
    ok: true,
  });
  findings.push({
    measure: "Longest open database transaction",
    value: `${longestTransaction.toFixed(1)} s`,
    ok: longestTransaction <= TRANSACTION_LIMIT_S,
  });
  const describe = (values: number[]) =>
    `median ${(percentile(values, 0.5) / 1000).toFixed(1)} s, slowest ${(Math.max(...values) / 1000).toFixed(1)} s (${values.length} mails)`;
  findings.push({
    measure: "Reset mail with no export running",
    value: describe(quiet),
    ok: Math.max(...quiet) <= MAIL_LIMIT_MS,
  });
  findings.push({
    measure: "Reset mail during the exports, 40 at once first",
    value: describe(busy),
    ok: Math.max(...busy) <= MAIL_LIMIT_MS,
  });
  return findings;
}
