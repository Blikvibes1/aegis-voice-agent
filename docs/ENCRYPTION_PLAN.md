# Field-level encryption rollout plan

## Current status

The current remediation branch has a first contact-encryption slice wired into database reads and writes. Contact phone, name, email, tags and arbitrary fields are encrypted when the keyring is configured, with HMAC blind indexes for exact phone/email lookup. A controlled legacy-contact migration is available. This is **not full database encryption**: appointments, waitlist, intake, transcripts, tickets, sessions and other sensitive tables still require their own migrations. The existing go-live gate must continue to block healthcare/PHI tenants until the full migration is complete and verified.

## Sensitive data inventory

| Table | Sensitive columns / payloads | Required treatment |
|---|---|---|
| contacts | phone, phone_digits, name, email, tags, fields | Encrypt identity fields and arbitrary fields; replace phone_digits lookup with a keyed blind index |
| appointments | contact_name, contact_phone, contact_email, notes | Encrypt all contact data and free-text notes; preserve appointment IDs and scheduling timestamps only where operationally required |
| waitlist | contact_name, contact_phone, contact_email, notes | Encrypt identity fields and notes; use blind indexes for exact phone matching |
| intake_records | payer_name, member_id, group_number, reason_for_visit, allergies, medications, raw_fields | Encrypt every listed field and the raw JSON payload; keep writes disabled until complete |
| call_transcripts | from_number, to_number, recording_url, transcript, summary | Encrypt numbers, recording references, transcript and summary; enforce retention and consent separately |
| tickets | contact_phone, contact_name, subject, body | Encrypt identity fields and free text |
| sessions | messages, meta | Encrypt the entire serialized payload; enforce TTL deletion |
| crm_events | summary, next_action | Encrypt free-text fields; restrict access |
| audit_log | actor, detail | Encrypt or strictly sanitize details so PII/PHI is never logged in plaintext |
| outbound_webhooks | target_url, payload | Encrypt payload and any URL containing credentials or personal data |
| outbound_calls | contact_phone, contact_name, result | Encrypt identity fields and free-text results |
| outbound_campaigns | script, target_filter | Review for embedded personal data; encrypt if filters/scripts contain it |
| job_runs | detail | Sanitize and encrypt any job detail that can contain customer data |

FAQ content and static business configuration are not automatically personal data, but must still be reviewed for accidental customer-specific content. API key hashes are already one-way hashes and should remain hashed.

## Cryptographic design

- AES-256-GCM with a fresh 96-bit nonce and 128-bit authentication tag for every encrypted value.
- Versioned envelope: enc:v1:<key-id>:<nonce>:<tag>:<ciphertext>.
- Associated data binds ciphertext to its row and column, for example contacts.phone:<contact-id>, preventing ciphertext swapping between records or fields.
- A keyring supports old keys for decryption and one active key for new writes. Rotation means re-encrypting values with the new active key before retiring old keys.
- A separate 32-byte lookup key creates HMAC-SHA-256 blind indexes for exact normalized phone/email lookup. Never store raw normalized phone digits as the lookup index.
- Keys must come from a secret manager or protected deployment environment, not from source control or the SQLite database. Backups and key recovery must be tested.

## Implemented slice (current branch)

- Contact inserts and updates encrypt phone, name, email, tags and arbitrary fields with AES-256-GCM and row/column associated data when encryption keys are configured.
- Contact phone and email lookup use HMAC-SHA-256 blind indexes; raw lookup values are not stored in lookup columns.
- Production refuses contact persistence without the encryption keyring and lookup key.
- Existing contact rows still require a controlled migration before production encryption is enabled. Other sensitive tables remain plaintext until their own migrations are implemented.

## Rollout sequence

1. Review every database read/write path and every log/export/webhook path.
2. Configure a versioned keyring and independent lookup key in the deployment secret store.
3. Add encrypted columns and blind-index columns with additive migrations; do not overwrite legacy values in place.
4. Update all write paths to encrypt before persistence and all read paths to decrypt with table/column/row associated data.
5. Update phone/email lookup queries to use HMAC blind indexes; remove plaintext lookup indexes only after backfill verification.
6. Build a dry-run migration report showing counts of plaintext, encrypted, malformed and undecryptable values. Preserve a rollback backup.
7. Backfill existing rows in a transactionally safe, resumable migration; never purge legacy data without explicit authorization.
8. Verify rotation, restore-from-backup, tamper detection, wrong-AAD rejection and retention deletion.
9. Only then change the PHI go-live gate. Intake writes remain disabled until its own fields and legacy records are verified.

## Contact migration command

The first legacy-data migration is `npm run migrate:encrypt-contacts`. It defaults to a read-only dry run and processes records in bounded batches. Apply mode requires both `--apply` and the explicit `--backup-confirmed` acknowledgement. Run the dry run first, preserve and verify a database backup, then apply using the same keyring that will be used by the application. The script is idempotent for already-encrypted fields and authenticates existing envelopes before skipping them. It covers contacts only; no other table is yet covered by this migration.

## Release rules

- Missing keys, malformed envelopes, unknown key IDs, authentication-tag failures or legacy plaintext in a protected field must fail closed.
- Never log decrypted values, encryption keys, lookup keys or OTPs.
- Do not treat adding the crypto helper alone as proof that the database is encrypted.
- Healthcare/PHI go-live remains blocked until all relevant tables, old records, backups, logs and outbound paths are covered.
