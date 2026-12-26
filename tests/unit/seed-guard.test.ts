import { spawn, spawnSync } from "child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertSeedAllowed } from "../../prisma/seed-guard";

describe("seed guard", () => {
  it("refuses to seed when NODE_ENV is production", () => {
    expect(() => assertSeedAllowed({ NODE_ENV: "production" })).toThrow(
      /production/,
    );
  });

  it.each([["development"], ["test"], [undefined]])(
    "allows seeding when NODE_ENV is %s",
    (NODE_ENV) => {
      expect(() => assertSeedAllowed({ NODE_ENV })).not.toThrow();
    },
  );

  it("stops the seed script before it touches the database in production", () => {
    const result = spawnSync("pnpm", ["exec", "tsx", "prisma/seed.ts"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        // Nothing listens here: reaching the database would fail differently.
        DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:1/none",
      },
      timeout: 60_000,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(
      /Refusing to seed.*production/,
    );
    expect(result.stdout).not.toContain("Creating test users");
  }, 60_000);
});

describe("seed environment", () => {
  /** Runs the seed the way `pnpm db:seed` does, with settings only in a file. */
  async function seedWithEnvFile(lines: string[]) {
    const directory = await mkdtemp(join(tmpdir(), "memoria-seed-env-"));
    const envFile = join(directory, "dev.env");
    await writeFile(envFile, lines.join("\n"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MEMORIA_ENV_FILE: envFile,
    };
    delete env.DATABASE_URL;
    delete env.MEMORIA_SKIP_ENV_FILE_LOAD;
    delete (env as Record<string, string | undefined>).NODE_ENV;
    try {
      const child = spawn("pnpm", ["exec", "tsx", "prisma/seed.ts"], { env });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const [status] = await once(child, "close");
      return { status: status as number, output };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("connects to the database named in the env file", async () => {
    // Stands in for PostgreSQL: it only shows where the seed connects.
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      const { status } = await seedWithEnvFile([
        `DATABASE_URL="postgresql://dev:dev@127.0.0.1:${port}/dev"`,
      ]);
      expect(status).not.toBe(0);
      expect(connections).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  }, 60_000);

  it("refuses when the env file says production", async () => {
    const { status, output } = await seedWithEnvFile([
      "NODE_ENV=production",
      'DATABASE_URL="postgresql://nobody:nothing@127.0.0.1:1/none"',
    ]);
    expect(status).not.toBe(0);
    expect(output).toMatch(/Refusing to seed.*production/);
  }, 60_000);
});
