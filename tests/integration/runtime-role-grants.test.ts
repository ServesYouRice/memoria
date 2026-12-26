/**
 * IMP-149 (handbook ME-02): where the "memoria_app" role exists, the grants
 * migration lets it read and write rows but not change the schema. Without
 * the role (most local databases) there is nothing to check.
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

afterAll(() => prisma.$disconnect());

describe("runtime role grants", () => {
  it("gives memoria_app data access and no schema rights", async () => {
    const [role] = await prisma.$queryRaw<{ exists: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memoria_app') AS exists`;
    if (!role?.exists) return;
    const [rights] = await prisma.$queryRaw<
      {
        write: boolean;
        createInSchema: boolean;
        writeHistory: boolean;
        readHistory: boolean;
      }[]
    >`
      SELECT
        has_table_privilege('memoria_app', '"User"', 'SELECT, INSERT, UPDATE, DELETE') AS "write",
        has_schema_privilege('memoria_app', 'public', 'CREATE') AS "createInSchema",
        has_table_privilege('memoria_app', '_prisma_migrations', 'INSERT') AS "writeHistory",
        has_table_privilege('memoria_app', '_prisma_migrations', 'SELECT') AS "readHistory"`;
    expect(rights).toEqual({
      write: true,
      createInSchema: false,
      writeHistory: false,
      readHistory: true,
    });
  });

  it("keeps every other login of the server out of the database", async () => {
    const migration = readFileSync(
      "prisma/migrations/20261225010000_database_connect_right/migration.sql",
      "utf8",
    );
    const undo = new Error("roll back");
    const mayConnect = async (
      tx: Pick<PrismaClient, "$queryRaw">,
      role: string,
    ) => {
      const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT has_database_privilege(${role}, current_database(), 'CONNECT') AS ok`;
      return row?.ok;
    };
    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe("CREATE ROLE connect_test_stranger LOGIN");
        await tx.$executeRawUnsafe(
          `DO $$ BEGIN
             EXECUTE format('GRANT CONNECT ON DATABASE %I TO PUBLIC', current_database());
             IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memoria_app') THEN
               CREATE ROLE memoria_app LOGIN;
             END IF;
           END $$`,
        );
        expect(await mayConnect(tx, "connect_test_stranger")).toBe(true);
        await tx.$executeRawUnsafe(migration);
        await tx.$executeRawUnsafe(migration);
        expect(await mayConnect(tx, "connect_test_stranger")).toBe(false);
        expect(await mayConnect(tx, "memoria_app")).toBe(true);
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
  });
});
