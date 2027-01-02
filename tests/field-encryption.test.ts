import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { createFieldEncryption, parseFieldEncryptionConfig } from "../src/security/field-encryption.js";

const key1 = randomBytes(32);
const key2 = randomBytes(32);
const lookupKey = randomBytes(32);
const k1 = key1.toString("base64");
const lookup = lookupKey.toString("base64");

const first = createFieldEncryption({
  activeKeyId: "k1",
  keys: { k1: key1 },
  lookupKey,
});
const aad = "contacts.phone:contact_123";
const plaintext = "+233201234567";
const encryptedA = first.encrypt(plaintext, aad);
const encryptedB = first.encrypt(plaintext, aad);

assert.notEqual(encryptedA, encryptedB, "AES-GCM encryption must use a fresh IV");
assert.match(encryptedA, /^enc:v1:k1:/);
assert.equal(first.decrypt(encryptedA, aad), plaintext);
assert.throws(() => first.decrypt(encryptedA, "appointments.contact_phone:apt_1"), /authentication_failed/);
assert.throws(() => first.decrypt(plaintext, aad), /plaintext_value_requires_migration/);

// Change an authentication-tag byte, not the final base64url character:
// the final character can contain unused padding bits and decode identically.
const envelopeParts = encryptedA.split(":");
const tag = envelopeParts[4]!;
envelopeParts[4] = (tag[0] === "A" ? "B" : "A") + tag.slice(1);
const tampered = envelopeParts.join(":");
assert.throws(() => first.decrypt(tampered, aad), /authentication_failed/);

const rotated = createFieldEncryption({
  activeKeyId: "k2",
  keys: { k1: key1, k2: key2 },
  lookupKey,
});
assert.equal(rotated.decrypt(encryptedA, aad), plaintext);
const reencrypted = rotated.encrypt(rotated.decrypt(encryptedA, aad), aad);
assert.match(reencrypted, /^enc:v1:k2:/);
assert.equal(rotated.decrypt(reencrypted, aad), plaintext);

const indexA = first.blindIndex("233201234567");
const indexB = rotated.blindIndex("233201234567");
assert.equal(indexA, indexB, "blind indexes stay stable when the independent lookup key is retained");
assert.notEqual(indexA, "233201234567");
assert.throws(() => parseFieldEncryptionConfig("{}", "k1", lookup), /keyring_size/);
assert.throws(() => parseFieldEncryptionConfig(JSON.stringify({ k1 }), "missing", lookup), /active_encryption_key_missing/);
assert.equal(parseFieldEncryptionConfig(JSON.stringify({ k1 }), "k1", lookup).activeKeyId, "k1");

console.log("field-encryption.test.ts passed");
