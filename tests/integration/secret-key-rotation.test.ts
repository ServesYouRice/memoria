/**
 * IMP-165 — stored secrets stay readable while the encryption key is
 * replaced: mixed key versions, legacy payloads, an outstanding mail
 * delivery, and a conversion that stops halfway and runs again. Keys here are
 * synthetic and no secret value is logged.
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as EnvModule from "@/lib/env";

const keys = vi.hoisted(() => ({
  current: "first-synthetic-key-0123456789abcdef",
  version: undefined as string | undefined,
  previous: undefined as string | undefined,
}));

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get(target, property) {
        if (property === "MODEL_CREDENTIAL_ENCRYPTION_KEY") return keys.current;
        if (property === "MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION")
          return keys.version;
        if (property === "MODEL_CREDENTIAL_PREVIOUS_KEYS") return keys.previous;
        return Reflect.get(target, property);
      },
    }),
  };
});

import { prisma } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/agents/crypto";

const FIRST = "first-synthetic-key-0123456789abcdef";
const SECOND = "second-synthetic-key-0123456789abcdef";

/** An unversioned payload as written before SEC-24, with the first key. */
function legacyPayload(secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(FIRST).digest(),
    iv,
  );
  const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted]
    .map((part) => part.toString("base64"))
    .join(".");
}

function useFirstKey() {
  keys.current = FIRST;
  keys.version = undefined;
  keys.previous = undefined;
}

function rotateToSecondKey(keepFirst: boolean) {
  keys.current = SECOND;
  keys.version = "v2";
  keys.previous = keepFirst ? `v1:${FIRST}` : undefined;
}

beforeEach(useFirstKey);

afterAll(async () => {
  useFirstKey();
  await prisma.$disconnect();
});

/** Other suites leave secret rows behind; counts below need a clean slate. */
async function clearSecretTables() {
  await prisma.modelCredential.deleteMany();
  await prisma.canvasShareInvitation.deleteMany();
  await prisma.passwordResetToken.deleteMany();
  await prisma.emailVerificationToken.deleteMany();
  await prisma.registrationInvite.deleteMany();
  await prisma.integrationAccount.deleteMany();
}

async function seed() {
  const user = await prisma.user.create({
    data: { email: `rotation-${Date.now()}-${Math.random()}@example.com` },
  });
  const credential = await prisma.modelCredential.create({
    data: {
      userId: user.id,
      provider: "OPENAI",
      label: "Synthetic",
      defaultModel: "model",
      encryptedSecret: encryptSecret("credential-one"),
      secretFingerprint: `fp-${Math.random()}`,
    },
  });
  const legacy = await prisma.modelCredential.create({
    data: {
      userId: user.id,
      provider: "OPENAI",
      label: "Legacy",
      defaultModel: "model",
      encryptedSecret: legacyPayload("credential-legacy"),
      secretFingerprint: `fp-${Math.random()}`,
    },
  });
  const delivery = await prisma.emailVerificationToken.create({
    data: {
      token: `hash-${Math.random()}`,
      email: user.email,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      deliverySecret: encryptSecret("verify-link-token"),
    },
  });
  const profile = await prisma.agentProfile.create({
    data: { userId: user.id, name: "Rotation" },
  });
  const integration = await prisma.integrationAccount.create({
    data: {
      agentProfileId: profile.id,
      providerType: "WEBHOOK",
      externalAccountId: `ext-${Math.random()}`,
      authMode: "TOKEN",
      encryptedSecretOrHash: "$argon2id$v=19$not-a-payload",
      replayCursor: {
        outboundSigningSecret: encryptSecret("signing-secret"),
        position: 7,
      },
    },
  });
  return { credential, legacy, delivery, integration };
}

async function readAll(ids: Awaited<ReturnType<typeof seed>>) {
  const [credential, legacy, delivery, integration] = await Promise.all([
    prisma.modelCredential.findUniqueOrThrow({
      where: { id: ids.credential.id },
    }),
    prisma.modelCredential.findUniqueOrThrow({ where: { id: ids.legacy.id } }),
    prisma.emailVerificationToken.findUniqueOrThrow({
      where: { id: ids.delivery.id },
    }),
    prisma.integrationAccount.findUniqueOrThrow({
      where: { id: ids.integration.id },
    }),
  ]);
  const cursor = integration.replayCursor as {
    outboundSigningSecret: string;
    position: number;
  };
  return {
    raw: {
      credential: credential.encryptedSecret,
      legacy: legacy.encryptedSecret,
      delivery: delivery.deliverySecret!,
      signing: cursor.outboundSigningSecret,
    },
    position: cursor.position,
    hash: integration.encryptedSecretOrHash,
  };
}

function decryptAll(raw: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(raw).map(([name, value]) => [name, decryptSecret(value)]),
  );
}

const PLAIN = {
  credential: "credential-one",
  legacy: "credential-legacy",
  delivery: "verify-link-token",
  signing: "signing-secret",
};

describe("encryption key rotation (IMP-165)", () => {
  it("keeps records written with the previous key readable after rotation", async () => {
    const ids = await seed();
    rotateToSecondKey(true);
    const { raw } = await readAll(ids);
    expect(decryptAll(raw)).toEqual(PLAIN);
    // New writes use the new key.
    expect(encryptSecret("fresh").startsWith("v2.")).toBe(true);
    expect(decryptSecret(encryptSecret("fresh"))).toBe("fresh");
  });

  it("converts in stages, survives an interrupted run, then lets the old key go", async () => {
    const { convertSecretsToCurrentKey, countSecretKeyUsage } =
      await import("@/lib/agents/secret-rotation");
    await clearSecretTables();
    const ids = await seed();
    rotateToSecondKey(true);
    expect((await countSecretKeyUsage(prisma)).versions).toEqual({ v1: 4 });

    // Interrupted after two rows; everything stays readable.
    expect(
      (await convertSecretsToCurrentKey(prisma, { batchSize: 1, limit: 2 }))
        .converted,
    ).toBe(2);
    expect(decryptAll((await readAll(ids)).raw)).toEqual(PLAIN);
    expect((await countSecretKeyUsage(prisma)).versions).toEqual({
      v1: 2,
      v2: 2,
    });

    // Rerun to completion, and again: nothing left to do.
    expect((await convertSecretsToCurrentKey(prisma)).converted).toBe(2);
    expect(await convertSecretsToCurrentKey(prisma)).toEqual({
      converted: 0,
      unreadable: 0,
    });
    expect((await countSecretKeyUsage(prisma)).versions).toEqual({ v2: 4 });

    const after = await readAll(ids);
    expect(after.position).toBe(7);
    expect(after.hash).toBe("$argon2id$v=19$not-a-payload");

    // Only now may the first key be retired.
    rotateToSecondKey(false);
    expect(decryptAll(after.raw)).toEqual(PLAIN);
  });

  it("reports rows no configured key can read and leaves them unchanged", async () => {
    const { convertSecretsToCurrentKey } =
      await import("@/lib/agents/secret-rotation");
    await clearSecretTables();
    const ids = await seed();
    rotateToSecondKey(false);
    const before = await readAll(ids);
    expect(await convertSecretsToCurrentKey(prisma)).toEqual({
      converted: 0,
      unreadable: 4,
    });
    expect((await readAll(ids)).raw).toEqual(before.raw);
    expect(() => decryptSecret(before.raw.credential)).toThrow(
      "Unknown model credential key version: v1",
    );
  });
});
