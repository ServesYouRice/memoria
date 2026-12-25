import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "crypto";
import { env } from "@/lib/env";

// SEC-24: model credentials, integration secrets and queued mail links are
// encrypted with a dedicated, versioned key. Every payload carries its key
// version, so a key can be replaced without making older records unreadable
// (IMP-165):
// - MODEL_CREDENTIAL_ENCRYPTION_KEY is the key new payloads are written with,
//   under MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION (default "v1").
// - MODEL_CREDENTIAL_PREVIOUS_KEYS keeps earlier keys for reading only, as
//   comma-separated "<version>:<key>" entries. A previous key stays listed
//   until no record and no retained backup still uses it
//   (docs/operations/backup-recovery.md).
const DEFAULT_KEY_VERSION = "v1";
const KEY_VERSION_PATTERN = /^v[1-9][0-9]{0,3}$/;

function deriveKey(material: string) {
  return createHash("sha256").update(material).digest();
}

/** The version new payloads are written with. */
export function currentSecretKeyVersion(): string {
  return env.MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION || DEFAULT_KEY_VERSION;
}

/**
 * Parse MODEL_CREDENTIAL_PREVIOUS_KEYS ("v1:key,v2:key"). Throws on a
 * malformed entry, a repeated version, or the current version, without
 * echoing any key material.
 */
export function parsePreviousSecretKeys(
  value: string | undefined,
  current: string,
): Map<string, string> {
  const keys = new Map<string, string>();
  for (const entry of (value ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(":");
    const version = separator > 0 ? trimmed.slice(0, separator) : "";
    const key = separator > 0 ? trimmed.slice(separator + 1) : "";
    if (!KEY_VERSION_PATTERN.test(version) || !key) {
      throw new Error(
        "MODEL_CREDENTIAL_PREVIOUS_KEYS entries must look like <version>:<key>",
      );
    }
    if (version === current || keys.has(version)) {
      throw new Error(
        `MODEL_CREDENTIAL_PREVIOUS_KEYS lists key version ${version} twice`,
      );
    }
    keys.set(version, key);
  }
  return keys;
}

function getEncryptionKey(version: string = currentSecretKeyVersion()) {
  const current = currentSecretKeyVersion();
  if (version !== current) {
    const previous = parsePreviousSecretKeys(
      env.MODEL_CREDENTIAL_PREVIOUS_KEYS,
      current,
    ).get(version);
    if (!previous) {
      throw new Error(`Unknown model credential key version: ${version}`);
    }
    return deriveKey(previous);
  }

  const dedicatedKey = env.MODEL_CREDENTIAL_ENCRYPTION_KEY;
  if (!dedicatedKey) {
    // Production always has a dedicated key (enforced in env.ts). Falling back
    // to AUTH_SECRET is a dev/test-only convenience and must never ship.
    if (env.NODE_ENV === "production") {
      throw new Error(
        "MODEL_CREDENTIAL_ENCRYPTION_KEY is required to encrypt model credentials",
      );
    }
    return deriveKey(env.AUTH_SECRET);
  }

  return deriveKey(dedicatedKey);
}

/**
 * The key version a payload was written with, or null for something that is
 * not an encrypted payload (an argon2 hash, say). Unversioned payloads from
 * before SEC-24 were written with "v1".
 */
export function secretKeyVersion(payload: string): string | null {
  const parts = payload.split(".");
  if (parts.length === 4 && KEY_VERSION_PATTERN.test(parts[0])) return parts[0];
  if (parts.length === 3 && parts.every(Boolean)) return DEFAULT_KEY_VERSION;
  return null;
}

/**
 * Re-encrypt a payload with the current key; a payload already written with
 * it is returned unchanged, so a conversion can be run again safely.
 */
export function reencryptSecret(payload: string): string {
  if (
    payload.split(".").length === 4 &&
    secretKeyVersion(payload) === currentSecretKeyVersion()
  )
    return payload;
  return encryptSecret(decryptSecret(payload));
}

export function encryptSecret(secret: string): string {
  const version = currentSecretKeyVersion();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(version), iv);
  const encrypted = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    version,
    iv.toString("base64"),
    tag.toString("base64"),
    encrypted.toString("base64"),
  ].join(".");
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(".");

  // Versioned payloads are "<version>.<iv>.<tag>.<ciphertext>"; legacy payloads
  // written before SEC-24 are the unversioned "<iv>.<tag>.<ciphertext>" and
  // were written with the "v1" key.
  let version = DEFAULT_KEY_VERSION;
  let ivPart: string | undefined;
  let tagPart: string | undefined;
  let encryptedPart: string | undefined;

  if (parts.length === 4) {
    [version, ivPart, tagPart, encryptedPart] = parts;
  } else if (parts.length === 3) {
    [ivPart, tagPart, encryptedPart] = parts;
  }

  if (!ivPart || !tagPart || !encryptedPart) {
    throw new Error("Invalid encrypted secret payload");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(version),
    Buffer.from(ivPart, "base64"),
  );

  decipher.setAuthTag(Buffer.from(tagPart, "base64"));

  return Buffer.concat([
    decipher.update(Buffer.from(encryptedPart, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function fingerprintSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}
