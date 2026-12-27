/**
 * Which DATABASE_URL settings make memoria check the database server's
 * certificate: the app (node-postgres) and the migrations (Prisma's schema
 * engine) spell them differently, see docs. Against a small TLS server that
 * speaks the first two PostgreSQL messages; what counts is whether the client
 * sends its login after the handshake.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let dir: string;
let server: Server;
let logins = 0;

/** A certificate authority and a server certificate for `localhost` from it. */
function authority(name: string) {
  const request = (...args: string[]) =>
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-days", "2", "-nodes", "-newkey", "ec"],
        ...["-pkeyopt", "ec_paramgen_curve:prime256v1", ...args],
      ],
      { cwd: dir, stdio: "ignore" },
    );
  request(
    ...["-subj", `/CN=${name}`],
    ...["-keyout", `${name}-ca.key`, "-out", `${name}-ca.crt`],
  );
  request(
    ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
    ...["-addext", "basicConstraints=critical,CA:FALSE"],
    ...["-CA", `${name}-ca.crt`, "-CAkey", `${name}-ca.key`],
    ...["-keyout", `${name}.key`, "-out", `${name}.crt`],
  );
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "memoria-cert-"));
  authority("right");
  authority("wrong");
  const key = readFileSync(path.join(dir, "right.key"));
  const cert = readFileSync(path.join(dir, "right.crt"));
  server = createServer((raw) => {
    raw.on("error", () => undefined);
    // SSLRequest, answered with "S": go on in TLS.
    raw.once("data", () => {
      raw.write("S");
      const tls = new TLSSocket(raw, { isServer: true, key, cert });
      tls.on("error", () => undefined);
      tls.once("data", () => {
        logins += 1;
        tls.destroy();
      });
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const clients: Record<
  string,
  {
    settings: (ca: string) => string;
    connect: (url: string) => Promise<unknown>;
  }
> = {
  "the app": {
    settings: (ca) => `sslmode=verify-full&sslrootcert=${ca}`,
    connect: async (url) => {
      vi.resetModules();
      vi.stubEnv("DATABASE_URL", url);
      vi.stubEnv("MEMORIA_SKIP_DB_EAGER_CONNECT", "true");
      delete (globalThis as { prisma?: unknown }).prisma;
      const { prisma } = await import("@/lib/db");
      try {
        await prisma.$queryRawUnsafe("SELECT 1");
      } finally {
        await prisma.$disconnect();
        delete (globalThis as { prisma?: unknown }).prisma;
      }
    },
  },
  "the migrations": {
    settings: (ca) => `sslmode=require&sslaccept=strict&sslcert=${ca}`,
    connect: (url) =>
      new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [
            path.resolve("node_modules/prisma/build/index.js"),
            ...["migrate", "status"],
            ...["--config", "prisma.config.integration.ts"],
          ],
          { env: { ...process.env, DATABASE_URL: url } },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      }),
  },
};

describe.each(Object.entries(clients))("%s", (_name, client) => {
  // The server never finishes the login, so every attempt fails in the end.
  async function loginsWith(ca: string, host = "localhost") {
    logins = 0;
    const { port } = server.address() as AddressInfo;
    const settings = client.settings(path.join(dir, `${ca}-ca.crt`));
    await expect(
      client.connect(`postgresql://app@${host}:${port}/db?${settings}`),
    ).rejects.toThrow();
    return logins;
  }

  it("logs in to the server its certificate authority vouches for", async () => {
    expect(await loginsWith("right")).toBeGreaterThan(0);
  });
  it("sends nothing to another authority's server", async () => {
    expect(await loginsWith("wrong")).toBe(0);
  });
  it("sends nothing when the certificate names another host", async () => {
    expect(await loginsWith("right", "127.0.0.1")).toBe(0);
  });
});
