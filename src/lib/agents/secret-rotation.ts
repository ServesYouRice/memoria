/**
 * IMP-165 — staged move of stored secrets to the current encryption key.
 *
 * Every column below holds payloads from `encryptSecret`. A conversion
 * re-encrypts rows still on an earlier key in small batches; each row is
 * replaced only while it still holds the value that was read, so a run that
 * stops halfway, runs twice or races a normal write leaves every row readable
 * with either key. `countSecretKeyUsage` says which key versions records still
 * need, so a previous key is not retired too early.
 *
 * @module lib/agents/secret-rotation
 */

import { Prisma } from "@/generated/prisma/client";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  currentSecretKeyVersion,
  reencryptSecret,
  secretKeyVersion,
} from "@/lib/agents/crypto";

type Db = PrismaClient | Prisma.TransactionClient;

/** Tables and text columns that hold encrypted payloads. */
const SECRET_COLUMNS = [
  { table: "ModelCredential", column: "encryptedSecret" },
  { table: "CanvasShareInvitation", column: "deliverySecret" },
  { table: "PasswordResetToken", column: "deliverySecret" },
  { table: "EmailVerificationToken", column: "deliverySecret" },
  { table: "RegistrationInvite", column: "deliverySecret" },
] as const;

/** A webhook signing secret kept inside a JSON column. */
const JSON_SECRET = {
  table: "IntegrationAccount",
  column: "replayCursor",
  key: "outboundSigningSecret",
} as const;

export interface SecretKeyUsage {
  /** Rows per key version, e.g. { v1: 3, v2: 40 }. */
  versions: Record<string, number>;
}

export interface SecretConversionResult {
  converted: number;
  /** Rows that could not be read with any configured key; left unchanged. */
  unreadable: number;
}

interface SecretRow {
  id: string;
  value: string;
}

function selectRows(
  db: Db,
  source: { table: string; column: string; key?: string },
  afterId: string,
  limit: number,
) {
  const table = Prisma.raw(`"${source.table}"`);
  const value = source.key
    ? Prisma.sql`${Prisma.raw(`"${source.column}"`)} ->> ${source.key}`
    : Prisma.raw(`"${source.column}"`);
  return db.$queryRaw<SecretRow[]>(Prisma.sql`
    SELECT "id", ${value} AS "value" FROM ${table}
    WHERE ${value} IS NOT NULL AND "id" > ${afterId}
    ORDER BY "id" ASC LIMIT ${limit}
  `);
}

async function replaceIfUnchanged(
  db: Db,
  source: { table: string; column: string; key?: string },
  row: SecretRow,
  next: string,
): Promise<number> {
  const table = Prisma.raw(`"${source.table}"`);
  const column = Prisma.raw(`"${source.column}"`);
  if (source.key) {
    return db.$executeRaw(Prisma.sql`
      UPDATE ${table}
      SET ${column} = jsonb_set(${column}::jsonb, ARRAY[${source.key}]::text[], to_jsonb(${next}::text))
      WHERE "id" = ${row.id} AND ${column} ->> ${source.key} = ${row.value}
    `);
  }
  return db.$executeRaw(Prisma.sql`
    UPDATE ${table} SET ${column} = ${next}
    WHERE "id" = ${row.id} AND ${column} = ${row.value}
  `);
}

const SOURCES: ReadonlyArray<{ table: string; column: string; key?: string }> =
  [...SECRET_COLUMNS, JSON_SECRET];

/** Count stored payloads per key version across every secret column. */
export async function countSecretKeyUsage(
  db: Db,
  batchSize = 500,
): Promise<SecretKeyUsage> {
  const versions: Record<string, number> = {};
  for (const source of SOURCES) {
    let afterId = "";
    for (;;) {
      const rows = await selectRows(db, source, afterId, batchSize);
      for (const row of rows) {
        const version = secretKeyVersion(row.value);
        if (version) versions[version] = (versions[version] ?? 0) + 1;
      }
      if (rows.length < batchSize) break;
      afterId = rows[rows.length - 1].id;
    }
  }
  return { versions };
}

/**
 * Re-encrypt up to `limit` rows that are not yet on the current key. Run it
 * until `converted` is 0; it is safe to stop and run again at any point.
 */
export async function convertSecretsToCurrentKey(
  db: Db,
  options: { batchSize?: number; limit?: number } = {},
): Promise<SecretConversionResult> {
  const batchSize = options.batchSize ?? 100;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const current = currentSecretKeyVersion();
  let converted = 0;
  let unreadable = 0;
  for (const source of SOURCES) {
    let afterId = "";
    while (converted < limit) {
      const rows = await selectRows(db, source, afterId, batchSize);
      for (const row of rows) {
        if (converted >= limit) break;
        const version = secretKeyVersion(row.value);
        if (!version) continue;
        if (version === current && row.value.split(".").length === 4) continue;
        let next: string;
        try {
          next = reencryptSecret(row.value);
        } catch {
          unreadable += 1;
          continue;
        }
        converted += await replaceIfUnchanged(db, source, row, next);
      }
      if (rows.length < batchSize) break;
      afterId = rows[rows.length - 1].id;
    }
  }
  return { converted, unreadable };
}
