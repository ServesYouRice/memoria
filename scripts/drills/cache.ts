/**
 * The cache is emptied, restarted and lost while people edit.
 *
 * Two people edit one canvas through different sync replicas and a third
 * writes over HTTP, without pause, while Redis is emptied, restarted, and
 * finally removed for 20 seconds and replaced by an empty one. Must hold:
 * everything is ready within 30 seconds of the cache's return, and every edit
 * a person made or got a success answer for is in the database at the end.
 */
import {
  APP_DIRECT_URL,
  APP_URL,
  SYNC_URLS,
  api,
  compose,
  createCanvas,
  createUser,
  noteBody,
  sleep,
  statusOf,
  until,
  type Finding,
} from "./stack";

const READY_LIMIT_MS = 30_000;
const OUTAGE_MS = 20_000;

const redis = (...args: string[]) =>
  compose(
    [
      "exec",
      "-T",
      "redis",
      "redis-cli",
      "--no-auth-warning",
      "-a",
      "memoria-e2e-redis-password",
      ...args,
    ],
    { allowFailure: true },
  );
const cacheAnswers = async () => (await redis("ping")).answer.includes("PONG");
const allReady = async () =>
  (
    await Promise.all([
      statusOf(`${APP_DIRECT_URL}/api/ready`),
      ...SYNC_URLS.map((url) => statusOf(`${url}/ready`)),
    ])
  ).every((status) => status === 200);

export async function cacheDrill(): Promise<Finding[]> {
  const { prisma } = await import("@/lib/db");
  const { connect } = await import("./sync-client");
  const { documentItems } =
    await import("@/lib/collaboration/sync/document-items");
  const { readPersistedCanvasDocument } =
    await import("@/lib/collaboration/sync/store");
  const owner = await createUser("cache-owner");
  const editor = await createUser("cache-editor");
  const canvasId = await createCanvas(owner, "Cache drill");
  await prisma.canvasShare.create({
    data: {
      canvasId,
      email: editor.email,
      recipientId: editor.id,
      role: "EDIT",
    },
  });
  const a = connect(SYNC_URLS[0]!, canvasId, owner);
  const b = connect(SYNC_URLS[1]!, canvasId, editor);
  await until("both editors", () => a.isSaved() && b.isSaved(), 20_000);

  const typed: Array<{ id: string; at: number; phase: string; by: "a" | "b" }> =
    [];
  const http = { accepted: [] as string[], refused: new Map<string, number>() };
  let longestRetryAfter = 0;
  let phase = "before";
  let running = true;
  const typing = (async () => {
    for (let turn = 0; running; turn += 1) {
      const by = turn % 2 === 0 ? "a" : "b";
      const id = (by === "a" ? a : b).addNote(`${phase} ${turn}`);
      typed.push({ id, at: Date.now(), phase, by });
      await sleep(125);
    }
  })();
  const writing = (async () => {
    for (let turn = 0; running; turn += 1) {
      const { status, json, retryAfter } = await api(
        owner,
        "POST",
        "/api/v1/canvas-items",
        noteBody(canvasId, `http ${turn}`, 400),
      );
      if (status === 201) http.accepted.push(json["id"] as string);
      else {
        longestRetryAfter = Math.max(longestRetryAfter, retryAfter);
        const key = `${phase}: HTTP ${status}`;
        http.refused.set(key, (http.refused.get(key) ?? 0) + 1);
      }
      await sleep(400);
    }
  })();

  const findings: Finding[] = [];
  const readyAgain = async (what: string) => {
    await until("the cache", cacheAnswers, 60_000);
    // Two good rounds: a check may still answer from before the fault.
    const waited = await until(
      `${what}: all processes ready`,
      async () => {
        if (!(await allReady())) return false;
        await sleep(1_000);
        return allReady();
      },
      READY_LIMIT_MS * 2,
    );
    findings.push({
      measure: `${what}: web and both sync replicas ready again`,
      value: `${(waited / 1000).toFixed(1)} s after the cache was back`,
      ok: waited <= READY_LIMIT_MS,
    });
  };

  try {
    await sleep(10_000);
    phase = "emptied";
    const { answer } = await redis("flushall");
    if (!answer.includes("OK"))
      throw new Error(`The cache was not emptied: ${answer}`);
    await readyAgain("Emptied");
    await sleep(10_000);

    phase = "restarted";
    await compose(["restart", "redis"]);
    await readyAgain("Restarted");
    await sleep(10_000);

    phase = "gone";
    await compose(["rm", "--stop", "--force", "--volumes", "redis"]);
    await sleep(OUTAGE_MS);
    const during = await statusOf(`${APP_DIRECT_URL}/api/ready`);
    findings.push({
      measure: "Gone for 20 s: web takes itself out of traffic",
      value: `readiness answers ${during}`,
      ok: during === 503,
    });
    phase = "replaced";
    await compose(["up", "-d", "--no-deps", "redis"]);
    await readyAgain("Replaced by an empty one");
    await sleep(10_000);
  } finally {
    running = false;
    await Promise.all([typing, writing]);
  }

  await until(
    "every edit to be confirmed",
    () => a.isSaved() && b.isSaved(),
    30_000,
  );
  const every = [...typed.map((edit) => edit.id), ...http.accepted];
  const missingIn = (has: (id: string) => boolean) =>
    every.filter((id) => !has(id)).length;
  await until(
    "both editors to show every edit",
    () =>
      [a, b].every(
        (client) => missingIn((id) => documentItems(client.doc).has(id)) === 0,
      ),
    30_000,
  ).catch(() => undefined);
  const persisted = await readPersistedCanvasDocument(prisma, canvasId);
  const rows = new Set(
    (
      await prisma.canvasItem.findMany({
        where: { canvasId, deletedAt: null },
        select: { id: true },
      })
    ).map((row) => row.id),
  );
  const places: Array<[string, (id: string) => boolean]> = [
    ["the first editor", (id) => documentItems(a.doc).has(id)],
    ["the second editor", (id) => documentItems(b.doc).has(id)],
    ["the stored document", (id) => documentItems(persisted!.doc).has(id)],
    ["the item rows", (id) => rows.has(id)],
  ];
  for (const [place, has] of places) {
    const missing = missingIn(has);
    findings.push({
      measure: `Edits missing in ${place}`,
      value: `${missing} of ${every.length} (${typed.length} typed, ${http.accepted.length} over HTTP)`,
      ok: missing === 0,
    });
  }
  for (const name of ["before", "emptied", "restarted", "gone", "replaced"]) {
    const delays = typed
      .filter((edit) => edit.phase === name)
      .map(
        (edit) =>
          ((edit.by === "a" ? b : a).seen.get(edit.id) ?? Infinity) - edit.at,
      );
    findings.push({
      measure: `Slowest edit to reach the other person, ${name}`,
      value: `${(Math.max(...delays) / 1000).toFixed(1)} s`,
      ok: Number.isFinite(Math.max(...delays)),
    });
  }
  // Without the cache no request can be counted against its limits, so the app
  // refuses writes it would otherwise have to accept unlimited.
  findings.push({
    measure: "HTTP writes refused (the person is told, nothing is kept)",
    value:
      [...http.refused].map(([key, count]) => `${count}× ${key}`).join(", ") ||
      "none",
    ok: ![...http.refused.keys()].some(
      (key) => key.startsWith("before") || key.startsWith("emptied"),
    ),
  });
  findings.push({
    measure: "Longest wait such an answer asks for",
    value: `${longestRetryAfter} s`,
    ok: longestRetryAfter <= READY_LIMIT_MS / 1000,
  });
  const session = await api(
    owner,
    "GET",
    "/api/v1/canvases",
    undefined,
    APP_URL,
  );
  findings.push({
    measure: "Still signed in with an empty cache",
    value: `HTTP ${session.status}`,
    ok: session.status === 200,
  });
  a.provider.destroy();
  b.provider.destroy();
  return findings;
}
