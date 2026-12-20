import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import {
  checkReleaseMigrations,
  evaluateReadiness,
} from "@/lib/operations/readiness";

afterAll(() => prisma.$disconnect());

describe("release schema probes on PostgreSQL", () => {
  it("keeps the old release serving during expansion, failure and recovery", async () => {
    await prisma.$transaction(async (tx) => {
      // pg_temp shadows the ledger only on this connection. The real migration
      // ledger and production schema are never modified by this drill.
      await tx.$executeRaw`CREATE TEMP TABLE "_prisma_migrations" (
        migration_name text, finished_at timestamptz, rolled_back_at timestamptz, logs text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO "_prisma_migrations" (migration_name, finished_at) VALUES ('old', NOW())`;
      const probe = (required: string[]) =>
        evaluateReadiness([
          {
            name: "database",
            effect: "traffic",
            run: () => tx.$queryRaw`SELECT 1`,
          },
          {
            name: "migrations",
            effect: "traffic",
            run: () => checkReleaseMigrations(required, tx),
          },
        ]);
      expect((await probe(["old"])).status).toBe("ready");
      expect((await probe(["old", "new"])).status).toBe("unavailable");
      await tx.$executeRaw`INSERT INTO "_prisma_migrations" (migration_name) VALUES ('new')`;
      for (const phase of ["running", "failed"]) {
        await tx.$executeRaw`UPDATE "_prisma_migrations" SET logs = ${phase} WHERE migration_name = 'new'`;
        expect((await probe(["old"])).status).toBe("ready");
        expect((await probe(["old", "new"])).status).toBe("unavailable");
      }
      await tx.$executeRaw`UPDATE "_prisma_migrations" SET rolled_back_at = NOW() WHERE migration_name = 'new'`;
      expect((await probe(["old", "new"])).status).toBe("unavailable");
      await tx.$executeRaw`INSERT INTO "_prisma_migrations" (migration_name, finished_at) VALUES ('new', NOW())`;
      expect((await probe(["old"])).status).toBe("ready");
      expect((await probe(["old", "new"])).status).toBe("ready");
    });
  });
});
