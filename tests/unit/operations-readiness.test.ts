import { describe, expect, it, vi } from "vitest";
const database = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: database.query } }));
import {
  evaluateReadiness,
  defaultChecks,
  type ReadinessCheckDefinition,
} from "@/lib/operations/readiness";
import {
  publicStatusSchema,
  toPublicStatus,
} from "@/lib/operations/public-status";

function check(
  name: ReadinessCheckDefinition["name"],
  effect: ReadinessCheckDefinition["effect"],
  run: () => Promise<unknown>,
): ReadinessCheckDefinition {
  return { name, effect, run };
}

describe("operations readiness policy", () => {
  it("keeps the previous release ready during a running or failed expand migration", async () => {
    for (const finishedAt of [null, new Date()]) {
      database.query.mockResolvedValue([
        {
          migration_name: "old",
          finished_at: new Date(),
          rolled_back_at: null,
        },
        {
          migration_name: "new",
          finished_at: finishedAt,
          rolled_back_at: null,
        },
      ]);
      const migration = defaultChecks(["old"]).find(
        (check) => check.name === "migrations",
      )!;
      expect((await evaluateReadiness([migration])).status).toBe("ready");
    }
  });

  it("refuses a release until all of its own migrations have finished", async () => {
    const migration = defaultChecks(["old", "new"]).find(
      (check) => check.name === "migrations",
    )!;
    database.query.mockResolvedValue([
      { migration_name: "old", finished_at: new Date(), rolled_back_at: null },
      { migration_name: "new", finished_at: null, rolled_back_at: null },
    ]);
    expect((await evaluateReadiness([migration])).status).toBe("unavailable");
    database.query.mockResolvedValue([
      { migration_name: "old", finished_at: new Date(), rolled_back_at: null },
      { migration_name: "new", finished_at: new Date(), rolled_back_at: null },
    ]);
    expect((await evaluateReadiness([migration])).status).toBe("ready");
  });

  it("removes traffic when a required dependency fails", async () => {
    const snapshot = await evaluateReadiness([
      check("database", "traffic", async () => {
        throw new Error("down");
      }),
      check("upload-storage", "feature", async () => undefined),
    ]);
    expect(snapshot.status).toBe("unavailable");
  });

  it("keeps traffic while reporting a feature degradation", async () => {
    const snapshot = await evaluateReadiness([
      check("database", "traffic", async () => undefined),
      check("upload-storage", "feature", async () => {
        throw new Error("down");
      }),
    ]);
    expect(snapshot.status).toBe("degraded");
    expect(toPublicStatus(snapshot.status)).toBe("degraded");
  });

  it("bounds dependency checks and exposes no detail publicly", async () => {
    const snapshot = await evaluateReadiness(
      [check("redis", "traffic", () => new Promise(() => undefined))],
      5,
    );
    const publicPayload = {
      status: toPublicStatus(snapshot.status),
      checkedAt: snapshot.checkedAt,
    };
    expect(snapshot.status).toBe("unavailable");
    expect(publicStatusSchema.parse(publicPayload)).toEqual(publicPayload);
    expect(publicPayload).not.toHaveProperty("checks");
  });
});
