import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { getEnv } from "../config/env.js";

const ENVELOPE_PREFIX = "enc:v1:";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type FieldEncryptionConfig = {
  activeKeyId: string;
  keys: Record<string, Buffer>;
  lookupKey: Buffer;
};

export type FieldEncryption = {
  encrypt(plaintext: string, associatedData: string): string;
  decrypt(envelope: string, associatedData: string): string;
  blindIndex(normalizedValue: string): string;
  activeKeyId: string;
};

function validateConfig(config: FieldEncryptionConfig): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(config.activeKeyId)) {
    throw new Error("invalid_active_encryption_key_id");
  }
  if (!config.keys || typeof config.keys !== "object" || Array.isArray(config.keys)) {
    throw new Error("invalid_encryption_keyring");
  }
  const activeKey = Object.hasOwn(config.keys, config.activeKeyId)
    ? config.keys[config.activeKeyId]
    : undefined;
  if (!Buffer.isBuffer(activeKey) || activeKey.length !== KEY_BYTES) {
    throw new Error("active_encryption_key_missing");
  }
  for (const [keyId, key] of Object.entries(config.keys)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(keyId) || !Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
      throw new Error("invalid_encryption_keyring");
    }
  }
  if (!Buffer.isBuffer(config.lookupKey) || config.lookupKey.length !== KEY_BYTES) {
    throw new Error("invalid_lookup_key");
  }
}

export function createFieldEncryption(config: FieldEncryptionConfig): FieldEncryption {
  validateConfig(config);
  const copiedKeys = Object.create(null) as Record<string, Buffer>;
  for (const [keyId, key] of Object.entries(config.keys)) copiedKeys[keyId] = Buffer.from(key);
  const safeConfig: FieldEncryptionConfig = {
    activeKeyId: config.activeKeyId,
    keys: copiedKeys,
    lookupKey: Buffer.from(config.lookupKey),
  };
  validateConfig(safeConfig);

  return {
    activeKeyId: safeConfig.activeKeyId,

    encrypt(plaintext: string, associatedData: string): string {
      if (typeof plaintext !== "string" || !associatedData) throw new Error("invalid_encryption_input");
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", safeConfig.keys[safeConfig.activeKeyId], iv, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(Buffer.from(associatedData, "utf8"));
      const ciphertext = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return [
        "enc",
        "v1",
        safeConfig.activeKeyId,
        iv.toString("base64url"),
        tag.toString("base64url"),
        ciphertext.toString("base64url"),
      ].join(":");
    },

    decrypt(envelope: string, associatedData: string): string {
      if (!envelope.startsWith(ENVELOPE_PREFIX) || !associatedData) {
        throw new Error("plaintext_value_requires_migration");
      }
      const parts = envelope.split(":");
      if (parts.length !== 6 || parts[0] !== "enc" || parts[1] !== "v1") {
        throw new Error("unsupported_encryption_envelope");
      }
      const keyId = parts[2];
      const key = Object.hasOwn(safeConfig.keys, keyId) ? safeConfig.keys[keyId] : undefined;
      if (!key) throw new Error("decryption_key_unavailable");
      try {
        const iv = Buffer.from(parts[3], "base64url");
        const tag = Buffer.from(parts[4], "base64url");
        const ciphertext = Buffer.from(parts[5], "base64url");
        if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
          throw new Error("invalid_encryption_envelope");
        }
        const decipher = createDecipheriv("aes-256-gcm", key, iv, {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(Buffer.from(associatedData, "utf8"));
        decipher.setAuthTag(tag);
        return Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        throw new Error("encrypted_value_authentication_failed");
      }
    },

    blindIndex(normalizedValue: string): string {
      if (typeof normalizedValue !== "string" || !normalizedValue) {
        throw new Error("invalid_blind_index_input");
      }
      return createHmac("sha256", safeConfig.lookupKey)
        .update(normalizedValue, "utf8")
        .digest("hex");
    },
  };
}

export function decodeBase64Key(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== value) {
    throw new Error("encryption_keys_must_be_canonical_base64_32_byte_values");
  }
  return key;
}

export function parseFieldEncryptionConfig(
  keyringJson: string,
  activeKeyId: string,
  lookupKeyBase64: string
): FieldEncryptionConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(keyringJson);
  } catch {
    throw new Error("invalid_encryption_keyring_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_encryption_keyring_json");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 10) throw new Error("invalid_encryption_keyring_size");
  const keys = Object.create(null) as Record<string, Buffer>;
  for (const [keyId, value] of entries) {
    if (typeof value !== "string") throw new Error("invalid_encryption_keyring");
    keys[keyId] = decodeBase64Key(value);
  }
  const config = {
    activeKeyId,
    keys,
    lookupKey: decodeBase64Key(lookupKeyBase64),
  };
  validateConfig(config);
  return config;
}

export function fieldEncryptionFromEnv(): FieldEncryption {
  const env = getEnv();
  if (!env.DATA_ENCRYPTION_KEYS || !env.DATA_ENCRYPTION_ACTIVE_KEY_ID || !env.DATA_LOOKUP_KEY) {
    throw new Error("field_encryption_not_configured");
  }
  return createFieldEncryption(
    parseFieldEncryptionConfig(
      env.DATA_ENCRYPTION_KEYS,
      env.DATA_ENCRYPTION_ACTIVE_KEY_ID,
      env.DATA_LOOKUP_KEY
    )
  );
}


/** Optional in development; production refuses plaintext persistence. */
export function optionalFieldEncryptionFromEnv(): FieldEncryption | null {
  const env = getEnv();
  const configured = Boolean(env.DATA_ENCRYPTION_KEYS || env.DATA_ENCRYPTION_ACTIVE_KEY_ID || env.DATA_LOOKUP_KEY);
  if (!configured) {
    if (env.NODE_ENV === "production") throw new Error("field_encryption_required_in_production");
    return null;
  }
  return fieldEncryptionFromEnv();
}
