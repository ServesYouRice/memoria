import { parseArgs } from "node:util";
import { prisma } from "../src/lib/db";
import {
  accountsWithUploads,
  recomputeUploadQuota,
  type UploadQuotaTotals,
} from "../src/lib/uploads/recompute-quota";

// Compares the upload space accounts are charged for with their real files.
//   pnpm uploads:recompute-quota [<email or account id>] [--apply]
// Reports only, unless --apply is given. Safe while the app is running.

const usage =
  "Usage: pnpm uploads:recompute-quota [<email or account id>] [--apply]\n" +
  "Without an account it checks all of them. Without --apply it only reports.";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    apply: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.warn(usage);
  process.exit(0);
}
if (positionals.length > 1) {
  console.error(usage);
  process.exit(1);
}

const describe = (totals: UploadQuotaTotals) =>
  `${totals.assetCount} files, ${totals.totalBytes} bytes`;

try {
  let accounts: string[];
  const wanted = positionals[0]?.trim();
  if (wanted) {
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { id: wanted },
          { email: { equals: wanted, mode: "insensitive" } },
        ],
      },
      select: { id: true },
    });
    if (!user) throw new Error("There is no such account.");
    accounts = [user.id];
  } else {
    accounts = await accountsWithUploads(prisma);
  }

  let different = 0;
  for (const userId of accounts) {
    const drift = await recomputeUploadQuota(prisma, userId, {
      apply: values.apply,
    });
    if (!drift) continue;
    different += 1;
    console.warn(
      `${userId}: charged for ${describe(drift.stored)}; has ${describe(drift.actual)}.`,
    );
  }
  console.warn(
    `Checked ${accounts.length} accounts, ${different} differed` +
      (different === 0
        ? "."
        : values.apply
          ? " and were corrected."
          : ". Add --apply to correct them."),
  );
} catch (error) {
  console.error(
    `Could not recompute upload quota: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
