/**
 * IMP-165 — report or convert stored secrets to the current encryption key.
 *
 *   pnpm exec tsx scripts/rotate-secret-key.ts            # report key usage
 *   pnpm exec tsx scripts/rotate-secret-key.ts --convert  # re-encrypt rows
 *
 * Prints counts only, never secret values. See
 * docs/operations/backup-recovery.md for the whole rotation.
 */
import "../src/lib/env";
import { prisma } from "../src/lib/db";
import { currentSecretKeyVersion } from "../src/lib/agents/crypto";
import {
  convertSecretsToCurrentKey,
  countSecretKeyUsage,
} from "../src/lib/agents/secret-rotation";

const convert = process.argv.includes("--convert");
let failed = false;
try {
  if (convert) {
    const result = await convertSecretsToCurrentKey(prisma);
    console.warn(
      `Re-encrypted ${result.converted} records with ${currentSecretKeyVersion()}; ${result.unreadable} could not be read with any configured key.`,
    );
    failed = result.unreadable > 0;
  }
  const usage = await countSecretKeyUsage(prisma);
  console.warn(
    `Current key: ${currentSecretKeyVersion()}. Records per key version: ${JSON.stringify(usage.versions)}`,
  );
} finally {
  await prisma.$disconnect();
}
if (failed) process.exitCode = 1;
