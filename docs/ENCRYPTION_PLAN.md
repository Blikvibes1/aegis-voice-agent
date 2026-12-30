# Field-level encryption rollout plan

## Current status

The current remediation branch has encryption wired into 13 database tables: contacts, appointments, waitlist, intake records, tickets, CRM events, audit logs, sessions, call transcripts, outbound calls, outbound campaigns, outbound webhooks and job runs. Protected identity fields, free-text payloads, session messages, transcript content, recording references, webhook URLs and campaign data are encrypted at rest. Phone/email lookup indexes are tenant-scoped HMAC values. A bounded dry-run/apply migration and key-rotation path cover these tables. This is **not full database encryption**: remaining exports, logs, FAQ/config content and any unreviewed data paths still require review. The PHI go-live gate remains blocked pending production migration, backup/restore verification, retention and consent controls.

## Sensitive data inventory

| Table | Sensitive columns / payloads | Required treatment |
|---|---|---|
| contacts | phone, phone_digits, name, email, tags, fields | Encrypt identity fields and arbitrary fields; replace phone_digits lookup with a keyed blind index |
| appointments | contact_name, contact_phone, contact_email, notes | Encrypt all contact data and free-text notes; preserve appointment IDs and scheduling timestamps only where operationally required |
| waitlist | contact_name, contact_phone, contact_email, notes | Encrypt identity fields and notes; use blind indexes for exact phone matching |
| intake_records | payer_name, member_id, group_number, reason_for_visit, allergies, medications, raw_fields | Encrypt every listed field and the raw JSON payload; keep PHI writes gated until legacy migration, retention and consent controls are verified |
| call_transcripts | from_number, to_number, recording_url, transcript, summary | Encrypt numbers, recording references, transcript and summary; enforce retention and consent separately |
| tickets | contact_phone, contact_name, subject, body | Encrypt identity fields and free text |
| sessions | messages, meta | Encrypt the entire serialized payload; enforce TTL deletion |
| crm_events | outcome, summary, next_action | Encrypt all free-text fields; restrict access |
| audit_log | actor, detail | Encrypt actor identifiers and serialized detail payloads; keep action/timestamp queryable |
| outbound_webhooks | target_url, payload | Encrypt payload and any URL containing credentials or personal data |
| outbound_calls | contact_phone, contact_name, result | Encrypt identity fields and free-text results |
| outbound_campaigns | name, script, target_filter | Encrypt campaign name, script and target filter |
| job_runs | detail | Encrypt serialized job detail; keep job name/status/timestamp queryable |

FAQ content and static business configuration are not automatically personal data, but must still be reviewed for accidental customer-specific content. API key hashes are already one-way hashes and should remain hashed.

## Cryptographic design

- AES-256-GCM with a fresh 96-bit nonce and 128-bit authentication tag for every encrypted value.
- Versioned envelope: enc:v1:<key-id>:<nonce>:<tag>:<ciphertext>.
- Associated data binds ciphertext to its row and column, for example contacts.phone:<contact-id>, preventing ciphertext swapping between records or fields.
- A keyring supports old keys for decryption and one active key for new writes. Rotation means re-encrypting values with the new active key before retiring old keys.
- A separate 32-byte lookup key creates tenant-scoped HMAC-SHA-256 blind indexes for exact normalized phone/email lookup; the tenant ID is included in the HMAC input to prevent cross-tenant correlation. Never store raw normalized phone digits as the lookup index.
- Keys must come from a secret manager or protected deployment environment, not from source control or the SQLite database. Backups and key recovery must be tested.

## Implemented slice (current branch)

- Contact inserts and updates encrypt phone, name, email, tags and arbitrary fields with AES-256-GCM and row/column associated data when encryption keys are configured.
- Appointment inserts and reads encrypt/decrypt contact name, phone, email, notes and deposit URL. Deposit URL updates are encrypted as well.
- Waitlist inserts and reads encrypt/decrypt contact name, phone, email and notes.
- Intake records encrypt/decrypt payer name, member ID, group number, visit reason, allergies, medications and the serialized raw-fields payload.
- Tickets encrypt/decrypt contact phone/name, subject and body; status/source fields remain queryable.
- CRM event outcomes, summaries and next actions are encrypted; contact IDs and timestamps remain queryable.
- Audit actor identifiers and serialized detail payloads are encrypted; action names and timestamps remain queryable.
- Outbound webhook target URLs and payloads are encrypted.
- Job-run detail JSON is encrypted through a shared database helper used by reminder and review workers.
- Application logging recursively redacts common sensitive field names and masks phone/email patterns in log fields and message strings; this is defense in depth, not a substitute for reviewing every log/export path.
- Outbound campaign names, scripts and target filters are encrypted; outbound call phone/name/result fields are encrypted.
- Audit actors and serialized detail payloads are encrypted; event action names and timestamps remain queryable.
- Session message and metadata JSON payloads are encrypted on insert/update and decrypted on reads; the existing expiry timestamp and purge path remain queryable.
- Call transcript phone numbers, recording URLs, transcript text and summaries are encrypted on insert/update and decrypted on reads.
- Contact phone/email and appointment/waitlist phone lookups use HMAC-SHA-256 blind indexes; raw normalized lookup values are not stored in lookup columns.
- Production refuses these protected read/write paths without the encryption keyring and lookup key.
- The migration script covers contacts, appointments, waitlist, intake records, tickets, CRM events, audit log, sessions, call transcripts, outbound calls, outbound campaigns, outbound webhooks and job runs, defaults to read-only dry-run, uses bounded batches, and authenticates already-encrypted values. Existing records still require a controlled migration before encryption-enabled production code is deployed. Remaining unreviewed export/log paths still need review/encryption.

## Rollout sequence

1. Review every database read/write path and every log/export/webhook path.
2. Configure a versioned keyring and independent lookup key in the deployment secret store.
3. Add encrypted columns and blind-index columns with additive migrations; do not overwrite legacy values in place.
4. Update all write paths to encrypt before persistence and all read paths to decrypt with table/column/row associated data.
5. Update phone/email lookup queries to use HMAC blind indexes; remove plaintext lookup indexes only after backfill verification.
6. Build a dry-run migration report showing counts of plaintext, encrypted, malformed and undecryptable values. Preserve a rollback backup.
7. Backfill existing rows in a transactionally safe, resumable migration; never purge legacy data without explicit authorization.
8. Verify rotation, restore-from-backup, tamper detection, wrong-AAD rejection and retention deletion.
9. Only then change the PHI go-live gate. Healthcare/PHI intake writes remain disabled until legacy intake rows, protected retention and consent controls are verified.

## Sensitive-record migration command

Run `npm run migrate:encrypt-sensitive-records` (or the legacy alias `npm run migrate:encrypt-contacts`) for a read-only dry run across contacts, appointments, waitlist, intake records, tickets, CRM events, audit log, sessions, call transcripts, outbound calls, outbound campaigns, outbound webhooks and job runs. It processes records in bounded batches. Apply mode requires both `--apply` and the explicit `--backup-confirmed` acknowledgement. Run the dry run first, stop application writes during the maintenance window, preserve and verify a database backup, then apply using the same keyring that will be used by the application. The script is idempotent for already-encrypted fields and authenticates existing envelopes before skipping them. An integration test verifies that dry-run leaves data rows unchanged and apply encrypts the seeded legacy records across every covered table. The `--backup-confirmed` flag is an operator attestation; the script does not create or verify the backup. For key rotation, include `--rotate` in both dry-run and apply invocations, keep old decryption keys in the keyring until every row is rotated and restore tests pass, and use the new independent lookup key so blind indexes are recomputed. The migration integration test exercises old-key to new-key rotation.

## Release rules

- Missing keys, malformed envelopes, unknown key IDs, authentication-tag failures or legacy plaintext in a protected field must fail closed.
- Never log decrypted values, encryption keys, lookup keys or OTPs.
- Do not treat adding the crypto helper alone as proof that the database is encrypted.
- Healthcare/PHI go-live remains blocked until all relevant tables, old records, backups, logs and outbound paths are covered.
