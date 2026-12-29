import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readBackupSuccessTimestamp: vi.fn(),
}));

vi.mock("@/lib/operations/internal-auth", () => ({
  hasInternalOperationsAccess: () => true,
}));
vi.mock("@/lib/operations/readiness", () => ({
  evaluateReadiness: async () => ({ status: "ok", checks: [] }),
}));
vi.mock("@/lib/operations/runtime-metrics", () => ({
  OPERATIONAL_COUNTERS: [],
  readBackupSuccessTimestamp: mocks.readBackupSuccessTimestamp,
  readOperationalCounters: async () => ({}),
  readOperationalGauges: () => ({
    websocket_connections: 0,
    websocket_active_canvases: 0,
  }),
}));
const countJobs = vi.hoisted(() => vi.fn(async (_query: unknown) => 0));
vi.mock("@/lib/db", () => ({
  prisma: {
    outboxJob: { findFirst: async () => null, count: countJobs },
    agentAction: { count: async () => 0 },
  },
}));

import { GET } from "@/app/api/metrics/route";
import { FILE_DELETION_JOBS } from "@/lib/outbox/file-deletion";

async function scrape() {
  const res = await GET(new Request("http://localhost/api/metrics"));
  return (await res.text()).split("\n");
}

describe("GET /api/metrics backup age", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports an unknown backup timestamp as +Inf age and known 0", async () => {
    mocks.readBackupSuccessTimestamp.mockResolvedValue(0);
    const lines = await scrape();
    expect(lines).toContain("memoria_backup_age_seconds +Inf");
    expect(lines).toContain("memoria_backup_last_success_known 0");
    expect(lines).toContain("memoria_backup_last_success_timestamp_seconds 0");
  });

  it("reports a finite age and known 1 for a recorded backup", async () => {
    const now = Date.now() / 1_000;
    mocks.readBackupSuccessTimestamp.mockResolvedValue(Math.floor(now) - 60);
    const lines = await scrape();
    const age = lines.find((l) => l.startsWith("memoria_backup_age_seconds "));
    const value = Number(age?.split(" ")[1]);
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(59);
    expect(value).toBeLessThan(120);
    expect(lines).toContain("memoria_backup_last_success_known 1");
  });
});

describe("files that cannot be deleted", () => {
  it("are reported while their job is still tried, not only when it is dead", async () => {
    countJobs.mockImplementation(async (query) =>
      JSON.stringify(query).includes('"upload.delete"') ? 2 : 0,
    );
    const res = await GET(new Request("http://localhost/api/metrics"));
    const body = await res.text();
    expect(body).toMatch(/^memoria_file_deletions_failing 2$/m);
    expect(body).toMatch(/^memoria_outbox_dead_jobs 0$/m);
    expect(countJobs).toHaveBeenCalledWith({
      where: {
        type: { in: [...FILE_DELETION_JOBS] },
        status: { in: ["PENDING", "RUNNING"] },
        attempts: { gte: 8 },
      },
    });
  });
});
