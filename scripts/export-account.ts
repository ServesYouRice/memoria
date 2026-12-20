import "../src/lib/env";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { prisma } from "../src/lib/db";
import { buildArchive } from "../src/lib/account-export/outbox-handler";

// Operator-assisted fallback for a durable export request that exceeds the
// hosted archive budget. Run from an operator checkout, never from HTTP.
const [exportId, parentDirectory, ...extra] = process.argv.slice(2);
if (!exportId || !parentDirectory || extra.length) {
  throw new Error(
    "Usage: pnpm exec tsx scripts/export-account.ts <export-id> <private-output-directory>",
  );
}
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
let directory: string | undefined;
try {
  const request = await prisma.accountExport.findUniqueOrThrow({
    where: { id: exportId },
  });
  if (
    request.cancelRequestedAt ||
    request.status === "CANCELLED" ||
    request.status === "EXPIRED"
  ) {
    throw new Error("Export request is cancelled or expired");
  }
  directory = await mkdtemp(join(resolve(parentDirectory), "memoria-export-"));
  const outputPath = join(directory, "account.jsonl.gz");
  const result = await buildArchive(prisma, {
    exportId,
    userId: request.userId,
    outputPath,
    signal: controller.signal,
    budgets: {
      maxUncompressedBytes: Number.MAX_SAFE_INTEGER,
      maxArchiveBytes: Number.MAX_SAFE_INTEGER,
    },
  });
  console.log(
    JSON.stringify({
      outputPath,
      byteSize: result.byteSize,
      sha256: result.sha256,
    }),
  );
} catch (error) {
  if (directory) await rm(directory, { recursive: true, force: true });
  throw error;
} finally {
  await prisma.$disconnect();
}
