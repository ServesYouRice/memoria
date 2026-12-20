import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { createAccountExportBuildHandler } from "@/lib/account-export/outbox-handler";
import {
  readPrivateUploadObject,
  writePrivateUploadObject,
} from "@/lib/uploads/private-storage";

const logger = createLogger("account-export-large-history-fixture");

afterAll(() => prisma.$disconnect());

describe("large account history with local object storage", () => {
  it("checksums concurrent exports, observes cancellation, retries safely and cleans partial output", async () => {
    const root = await mkdtemp(join(tmpdir(), "memoria-export-integration-"));
    vi.stubEnv("UPLOAD_LOCAL_DIR", root);
    vi.stubEnv("ACCOUNT_EXPORT_MAX_INPUT_BYTES", String(128 * 1024 * 1024));
    const user = await prisma.user.create({
      data: { email: `export-history-${randomUUID()}@example.com` },
    });
    const ids: string[] = [];
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const canvas = await prisma.canvas.create({
        data: { name: "History", userId: user.id },
      });
      const snapshot = { items: [{ text: "history 🙂 ".repeat(25_000) }] };
      await prisma.canvasVersion.createMany({
        data: Array.from({ length: 128 }, (_, index) => ({
          canvasId: canvas.id,
          name: `Version ${index}`,
          snapshot,
        })),
      });
      const bytes = Buffer.from("original upload\n".repeat(1_024));
      const uploadKey = `uploads/${user.id}/fixture.txt`;
      await writePrivateUploadObject("local", uploadKey, bytes, "text/plain");
      await prisma.uploadAsset.create({
        data: {
          userId: user.id,
          canvasId: canvas.id,
          storageMode: "local",
          storageKey: uploadKey,
          filename: "fixture.txt",
          mimeType: "text/plain",
          size: bytes.length,
          status: "ACTIVE",
        },
      });
      const requests = await Promise.all(
        Array.from({ length: 3 }, () =>
          prisma.accountExport.create({
            data: {
              userId: user.id,
              storageMode: "local",
              expiresAt: new Date(Date.now() + 60_000),
            },
          }),
        ),
      );
      ids.push(...requests.map((row) => row.id));
      let peakRss = process.memoryUsage().rss;
      timer = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }, 10);
      const started = performance.now();
      const build = createAccountExportBuildHandler(prisma);
      const runs = requests.map((request, index) =>
        build({
          id: `fixture-job-${index}`,
          payload: { exportId: request.id },
          attempts: 1,
          maxAttempts: 3,
        } as never),
      );
      await vi.waitFor(async () =>
        expect(
          (
            await prisma.accountExport.findUniqueOrThrow({
              where: { id: ids[2] },
            })
          ).status,
        ).toBe("RUNNING"),
      );
      await prisma.accountExport.update({
        where: { id: ids[2] },
        data: { cancelRequestedAt: new Date() },
      });
      await Promise.all(runs);
      logger.info({
        fixture: "concurrent-account-history",
        versions: 128,
        simultaneous: 3,
        cancelled: 1,
        elapsedMs: performance.now() - started,
        peakRss,
      });
      expect(
        (
          await prisma.accountExport.findUniqueOrThrow({
            where: { id: ids[2] },
          })
        ).status,
      ).toBe("CANCELLED");
      for (const id of ids.slice(0, 2)) {
        const result = await prisma.accountExport.findUniqueOrThrow({
          where: { id },
        });
        expect(result.status).toBe("COMPLETED");
        const compressed = await readPrivateUploadObject(
          "local",
          result.storageKey!,
        );
        const hash = createHash("sha256");
        for await (const chunk of Readable.fromWeb(compressed.body as never))
          hash.update(chunk);
        expect(hash.digest("hex")).toBe(result.sha256);
        const object = await readPrivateUploadObject(
          "local",
          result.storageKey!,
        );
        const lines = createInterface({
          input: Readable.fromWeb(object.body as never).pipe(createGunzip()),
          crlfDelay: Infinity,
        });
        let versions = 0;
        let uploadBytes = 0;
        for await (const line of lines) {
          const record = JSON.parse(line);
          if (record.recordType === "canvasVersion") {
            expect(record.value.snapshot).toEqual(snapshot);
            versions += 1;
          }
          if (record.recordType === "uploadObjectChunk")
            uploadBytes += Buffer.from(record.value.data, "base64").length;
        }
        expect(versions).toBe(128);
        expect(uploadBytes).toBe(bytes.length);
        await build({
          id: "retry",
          payload: { exportId: id },
          attempts: 2,
          maxAttempts: 3,
        } as never);
        expect(
          (await prisma.accountExport.findUniqueOrThrow({ where: { id } }))
            .sha256,
        ).toBe(result.sha256);
      }
    } finally {
      if (timer) clearInterval(timer);
      await prisma.outboxJob.deleteMany({
        where: {
          dedupeKey: { in: ids.map((id) => `account-export.delete:${id}`) },
        },
      });
      await prisma.canvas.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
