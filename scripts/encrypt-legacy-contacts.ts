import { getDb, closeDb } from "../src/db/client.js";
import { fieldEncryptionFromEnv } from "../src/security/field-encryption.js";

const apply = process.argv.includes("--apply");
const rotateExisting = process.argv.includes("--rotate");
const batchArg = process.argv.find((arg) => arg.startsWith("--batch-size="));
const batchSize = batchArg ? Number(batchArg.slice("--batch-size=".length)) : 500;
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
  throw new Error("batch_size_must_be_between_1_and_5000");
}
if (apply && !process.argv.includes("--backup-confirmed")) {
  throw new Error("refusing_to_apply_without_--backup-confirmed");
}

const encryption = fieldEncryptionFromEnv();
const db = getDb();
const encrypted = (value: string, aad: string): string => {
  if (value.startsWith("enc:v1:")) {
    const decrypted = encryption.decrypt(value, aad); // authenticate existing envelopes before skipping
    const keyId = value.split(":")[2];
    return rotateExisting && keyId !== encryption.activeKeyId ? encryption.encrypt(decrypted, aad) : value;
  }
  return encryption.encrypt(value, aad);
};
const needsMigration = (value: string | null): boolean => {
  if (value === null) return false;
  if (!value.startsWith("enc:v1:")) return true;
  return rotateExisting && value.split(":")[2] !== encryption.activeKeyId;
};
const plaintext = (value: string | null, aad: string): string | null => {
  if (value === null) return null;
  return value.startsWith("enc:v1:") ? encryption.decrypt(value, aad) : value;
};

let cursor = "";
let scanned = 0;
let changed = 0;
try {
  while (true) {
    const rows = db.prepare(
      "SELECT id, tenant_id, phone, phone_digits, name, email, email_lookup, tags, fields FROM contacts WHERE id > ? ORDER BY id LIMIT ?"
    ).all(cursor, batchSize) as Array<{
      id: string; tenant_id: string; phone: string; phone_digits: string; name: string;
      email: string | null; email_lookup: string | null; tags: string; fields: string;
    }>;
    if (rows.length === 0) break;
    if (apply) db.exec("BEGIN IMMEDIATE;");
    try {
      const update = db.prepare(
        "UPDATE contacts SET phone = ?, phone_digits = ?, name = ?, email = ?, email_lookup = ?, tags = ?, fields = ? WHERE id = ?"
      );
      for (const row of rows) {
        const phonePlain = plaintext(row.phone, `contacts.phone:${row.id}`)!;
        const namePlain = plaintext(row.name, `contacts.name:${row.id}`)!;
        const emailPlain = plaintext(row.email, `contacts.email:${row.id}`);
        const tagsPlain = plaintext(row.tags, `contacts.tags:${row.id}`)!;
        const fieldsPlain = plaintext(row.fields, `contacts.fields:${row.id}`)!;
        const phoneDigits = phonePlain.replace(/[^0-9]/g, "");
        const emailNormalized = emailPlain?.trim().toLowerCase() ?? null;
        const expectedPhoneLookup = encryption.blindIndex(`${row.tenant_id}:${phoneDigits}`);
        const expectedEmailLookup = emailNormalized === null ? null : encryption.blindIndex(`${row.tenant_id}:${emailNormalized}`);
        const needsWork = needsMigration(row.phone) ||
          row.phone_digits !== expectedPhoneLookup ||
          needsMigration(row.name) ||
          (row.email !== null && needsMigration(row.email)) ||
          row.email_lookup !== expectedEmailLookup ||
          needsMigration(row.tags) ||
          needsMigration(row.fields);
        if (needsWork) changed++;
        if (apply) {
          update.run(
            encrypted(phonePlain, `contacts.phone:${row.id}`),
            encryption.blindIndex(`${row.tenant_id}:${phoneDigits}`),
            encrypted(namePlain, `contacts.name:${row.id}`),
            emailPlain === null ? null : encrypted(emailPlain, `contacts.email:${row.id}`),
            emailNormalized === null ? null : encryption.blindIndex(`${row.tenant_id}:${emailNormalized}`),
            encrypted(tagsPlain, `contacts.tags:${row.id}`),
            encrypted(fieldsPlain, `contacts.fields:${row.id}`),
            row.id
          );
        }
      }
      if (apply) db.exec("COMMIT;");
    } catch (error) {
      if (apply) db.exec("ROLLBACK;");
      throw error;
    }
    scanned += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }
  // Migrate appointment and waitlist PII with row/column-bound associated data.
  function migratePhoneTable(table: "appointments" | "waitlist") {
    let tableCursor = "";
    let tableScanned = 0;
    let tableChanged = 0;
    while (true) {
      const rows = table === "appointments"
        ? db.prepare("SELECT id, tenant_id, contact_phone, contact_phone_lookup, contact_name, contact_email, notes, deposit_url FROM appointments WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; tenant_id: string; contact_phone: string; contact_phone_lookup: string | null; contact_name: string; contact_email: string | null; notes: string | null; deposit_url: string | null }>
        : db.prepare("SELECT id, tenant_id, contact_phone, contact_phone_lookup, contact_name, contact_email, notes FROM waitlist WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; tenant_id: string; contact_phone: string; contact_phone_lookup: string | null; contact_name: string; contact_email: string | null; notes: string | null }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const phoneAad = `${table}.contact_phone:${row.id}`;
          const nameAad = `${table}.contact_name:${row.id}`;
          const emailAad = `${table}.contact_email:${row.id}`;
          const notesAad = `${table}.notes:${row.id}`;
          const phonePlain = plaintext(row.contact_phone, phoneAad)!;
          const namePlain = plaintext(row.contact_name, nameAad)!;
          const emailPlain = plaintext(row.contact_email, emailAad);
          const notesPlain = plaintext(row.notes, notesAad);
          const phoneDigits = phonePlain.replace(/[^0-9]/g, "");
          const expectedLookup = encryption.blindIndex(`${row.tenant_id}:${phoneDigits}`);
          let depositUrlPlain: string | null = null;
          let needsWork = needsMigration(row.contact_phone) || row.contact_phone_lookup !== expectedLookup ||
            needsMigration(row.contact_name) || (row.contact_email !== null && needsMigration(row.contact_email)) ||
            (row.notes !== null && needsMigration(row.notes));
          if (table === "appointments") {
            const appointmentRow = row as typeof rows[number] & { deposit_url?: string | null };
            depositUrlPlain = plaintext(appointmentRow.deposit_url ?? null, `appointments.deposit_url:${row.id}`);
            if (appointmentRow.deposit_url != null && needsMigration(appointmentRow.deposit_url)) needsWork = true;
          }
          if (needsWork) tableChanged++;
          if (apply) {
            if (table === "appointments") {
              db.prepare("UPDATE appointments SET contact_phone = ?, contact_phone_lookup = ?, contact_name = ?, contact_email = ?, notes = ?, deposit_url = ? WHERE id = ?").run(
                encrypted(phonePlain, phoneAad), expectedLookup, encrypted(namePlain, nameAad),
                emailPlain === null ? null : encrypted(emailPlain, emailAad),
                notesPlain === null ? null : encrypted(notesPlain, notesAad),
                depositUrlPlain === null ? null : encrypted(depositUrlPlain, `appointments.deposit_url:${row.id}`), row.id);
            } else {
              db.prepare("UPDATE waitlist SET contact_phone = ?, contact_phone_lookup = ?, contact_name = ?, contact_email = ?, notes = ? WHERE id = ?").run(
                encrypted(phonePlain, phoneAad), expectedLookup, encrypted(namePlain, nameAad),
                emailPlain === null ? null : encrypted(emailPlain, emailAad),
                notesPlain === null ? null : encrypted(notesPlain, notesAad), row.id);
            }
          }
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) {
        if (apply) db.exec("ROLLBACK;");
        throw error;
      }
      tableScanned += rows.length;
      tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateIntakeRecords() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, payer_name, member_id, group_number, reason_for_visit, allergies, medications, raw_fields FROM intake_records WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; payer_name: string | null; member_id: string | null; group_number: string | null; reason_for_visit: string | null; allergies: string | null; medications: string | null; raw_fields: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const fields = ["payer_name", "member_id", "group_number", "reason_for_visit", "allergies", "medications"] as const;
          const values = Object.fromEntries(fields.map((field) => [field, plaintext(row[field], `intake_records.${field}:${row.id}`)])) as Record<(typeof fields)[number], string | null>;
          const rawFieldsAad = `intake_records.raw_fields:${row.id}`;
          const rawFieldsPlain = plaintext(row.raw_fields, rawFieldsAad)!;
          const needsWork = fields.some((field) => needsMigration(row[field])) || needsMigration(row.raw_fields);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE intake_records SET payer_name = ?, member_id = ?, group_number = ?, reason_for_visit = ?, allergies = ?, medications = ?, raw_fields = ? WHERE id = ?").run(
            ...fields.map((field) => values[field] === null ? null : encrypted(values[field]!, `intake_records.${field}:${row.id}`)),
            encrypted(rawFieldsPlain, rawFieldsAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateJobRuns() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, detail FROM job_runs WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; detail: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const detailAad = `job_runs.detail:${row.id}`;
          const detailPlain = plaintext(row.detail, detailAad)!;
          const needsWork = needsMigration(row.detail);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE job_runs SET detail = ? WHERE id = ?").run(encrypted(detailPlain, detailAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateOutboundWebhooks() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, target_url, payload FROM outbound_webhooks WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; target_url: string; payload: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const urlAad = `outbound_webhooks.target_url:${row.id}`; const payloadAad = `outbound_webhooks.payload:${row.id}`;
          const urlPlain = plaintext(row.target_url, urlAad)!; const payloadPlain = plaintext(row.payload, payloadAad)!;
          const needsWork = needsMigration(row.target_url) || needsMigration(row.payload);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE outbound_webhooks SET target_url = ?, payload = ? WHERE id = ?").run(encrypted(urlPlain, urlAad), encrypted(payloadPlain, payloadAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateOutboundCampaigns() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, name, script, target_filter FROM outbound_campaigns WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; name: string; script: string; target_filter: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const nameAad = `outbound_campaigns.name:${row.id}`; const scriptAad = `outbound_campaigns.script:${row.id}`; const filterAad = `outbound_campaigns.target_filter:${row.id}`;
          const namePlain = plaintext(row.name, nameAad)!; const scriptPlain = plaintext(row.script, scriptAad)!; const filterPlain = plaintext(row.target_filter, filterAad)!;
          const needsWork = needsMigration(row.name) || needsMigration(row.script) || needsMigration(row.target_filter);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE outbound_campaigns SET name = ?, script = ?, target_filter = ? WHERE id = ?").run(encrypted(namePlain, nameAad), encrypted(scriptPlain, scriptAad), encrypted(filterPlain, filterAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateOutboundCalls() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, contact_phone, contact_name, result FROM outbound_calls WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; contact_phone: string; contact_name: string | null; result: string | null }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const phoneAad = `outbound_calls.contact_phone:${row.id}`; const nameAad = `outbound_calls.contact_name:${row.id}`; const resultAad = `outbound_calls.result:${row.id}`;
          const phonePlain = plaintext(row.contact_phone, phoneAad)!; const namePlain = plaintext(row.contact_name, nameAad); const resultPlain = plaintext(row.result, resultAad);
          const needsWork = needsMigration(row.contact_phone) || (row.contact_name !== null && needsMigration(row.contact_name)) || (row.result !== null && needsMigration(row.result));
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE outbound_calls SET contact_phone = ?, contact_name = ?, result = ? WHERE id = ?").run(encrypted(phonePlain, phoneAad), namePlain === null ? null : encrypted(namePlain, nameAad), resultPlain === null ? null : encrypted(resultPlain, resultAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateCrmEvents() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, outcome, summary, next_action FROM crm_events WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; outcome: string; summary: string; next_action: string | null }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const outcomeAad = `crm_events.outcome:${row.id}`; const summaryAad = `crm_events.summary:${row.id}`; const nextAad = `crm_events.next_action:${row.id}`;
          const outcomePlain = plaintext(row.outcome, outcomeAad)!; const summaryPlain = plaintext(row.summary, summaryAad)!; const nextPlain = plaintext(row.next_action, nextAad);
          const needsWork = needsMigration(row.outcome) || needsMigration(row.summary) || (row.next_action !== null && needsMigration(row.next_action));
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE crm_events SET outcome = ?, summary = ?, next_action = ? WHERE id = ?").run(encrypted(outcomePlain, outcomeAad), encrypted(summaryPlain, summaryAad), nextPlain === null ? null : encrypted(nextPlain, nextAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateAuditLog() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, actor, detail FROM audit_log WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; actor: string | null; detail: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const actorAad = `audit_log.actor:${row.id}`; const detailAad = `audit_log.detail:${row.id}`;
          const actorPlain = plaintext(row.actor, actorAad); const detailPlain = plaintext(row.detail, detailAad)!;
          const needsWork = (row.actor !== null && needsMigration(row.actor)) || needsMigration(row.detail);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE audit_log SET actor = ?, detail = ? WHERE id = ?").run(actorPlain === null ? null : encrypted(actorPlain, actorAad), encrypted(detailPlain, detailAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateTickets() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, contact_phone, contact_name, subject, body FROM tickets WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; contact_phone: string | null; contact_name: string | null; subject: string; body: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const phoneAad = `tickets.contact_phone:${row.id}`; const nameAad = `tickets.contact_name:${row.id}`;
          const subjectAad = `tickets.subject:${row.id}`; const bodyAad = `tickets.body:${row.id}`;
          const phonePlain = plaintext(row.contact_phone, phoneAad); const namePlain = plaintext(row.contact_name, nameAad);
          const subjectPlain = plaintext(row.subject, subjectAad)!; const bodyPlain = plaintext(row.body, bodyAad)!;
          const needsWork = (row.contact_phone !== null && needsMigration(row.contact_phone)) ||
            (row.contact_name !== null && needsMigration(row.contact_name)) || needsMigration(row.subject) || needsMigration(row.body);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE tickets SET contact_phone = ?, contact_name = ?, subject = ?, body = ? WHERE id = ?").run(
            phonePlain === null ? null : encrypted(phonePlain, phoneAad), namePlain === null ? null : encrypted(namePlain, nameAad),
            encrypted(subjectPlain, subjectAad), encrypted(bodyPlain, bodyAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateSessions() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, messages, meta FROM sessions WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; messages: string; meta: string }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const messagesAad = `sessions.messages:${row.id}`; const metaAad = `sessions.meta:${row.id}`;
          const messagesPlain = plaintext(row.messages, messagesAad)!; const metaPlain = plaintext(row.meta, metaAad)!;
          const needsWork = needsMigration(row.messages) || needsMigration(row.meta);
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE sessions SET messages = ?, meta = ? WHERE id = ?").run(encrypted(messagesPlain, messagesAad), encrypted(metaPlain, metaAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  function migrateTranscripts() {
    let tableCursor = ""; let tableScanned = 0; let tableChanged = 0;
    while (true) {
      const rows = db.prepare("SELECT id, from_number, to_number, recording_url, transcript, summary FROM call_transcripts WHERE id > ? ORDER BY id LIMIT ?").all(tableCursor, batchSize) as Array<{ id: string; from_number: string | null; to_number: string | null; recording_url: string | null; transcript: string; summary: string | null }>;
      if (rows.length === 0) break;
      if (apply) db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of rows) {
          const fromAad = `call_transcripts.from_number:${row.id}`; const toAad = `call_transcripts.to_number:${row.id}`;
          const recordingAad = `call_transcripts.recording_url:${row.id}`; const transcriptAad = `call_transcripts.transcript:${row.id}`;
          const summaryAad = `call_transcripts.summary:${row.id}`;
          const fromPlain = plaintext(row.from_number, fromAad); const toPlain = plaintext(row.to_number, toAad);
          const recordingPlain = plaintext(row.recording_url, recordingAad); const transcriptPlain = plaintext(row.transcript, transcriptAad)!;
          const summaryPlain = plaintext(row.summary, summaryAad);
          const needsWork = (row.from_number !== null && needsMigration(row.from_number)) ||
            (row.to_number !== null && needsMigration(row.to_number)) ||
            (row.recording_url !== null && needsMigration(row.recording_url)) ||
            needsMigration(row.transcript) || (row.summary !== null && needsMigration(row.summary));
          if (needsWork) tableChanged++;
          if (apply) db.prepare("UPDATE call_transcripts SET from_number = ?, to_number = ?, recording_url = ?, transcript = ?, summary = ? WHERE id = ?").run(
            fromPlain === null ? null : encrypted(fromPlain, fromAad), toPlain === null ? null : encrypted(toPlain, toAad),
            recordingPlain === null ? null : encrypted(recordingPlain, recordingAad), encrypted(transcriptPlain, transcriptAad),
            summaryPlain === null ? null : encrypted(summaryPlain, summaryAad), row.id);
        }
        if (apply) db.exec("COMMIT;");
      } catch (error) { if (apply) db.exec("ROLLBACK;"); throw error; }
      tableScanned += rows.length; tableCursor = rows[rows.length - 1]!.id;
    }
    return { scanned: tableScanned, changed: tableChanged };
  }
  const appointmentMigration = migratePhoneTable("appointments");
  const waitlistMigration = migratePhoneTable("waitlist");
  const jobRunMigration = migrateJobRuns();
  const outboundWebhookMigration = migrateOutboundWebhooks();
  const outboundCampaignMigration = migrateOutboundCampaigns();
  const outboundCallMigration = migrateOutboundCalls();
  const crmMigration = migrateCrmEvents();
  const auditMigration = migrateAuditLog();
  const ticketMigration = migrateTickets();
  const intakeMigration = migrateIntakeRecords();
  const sessionMigration = migrateSessions();
  const transcriptMigration = migrateTranscripts();
  console.log(JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    contacts: { scanned, rows_needing_migration: changed },
    appointments: { scanned: appointmentMigration.scanned, rows_needing_migration: appointmentMigration.changed },
    waitlist: { scanned: waitlistMigration.scanned, rows_needing_migration: waitlistMigration.changed },
    job_runs: { scanned: jobRunMigration.scanned, rows_needing_migration: jobRunMigration.changed },
    outbound_webhooks: { scanned: outboundWebhookMigration.scanned, rows_needing_migration: outboundWebhookMigration.changed },
    outbound_campaigns: { scanned: outboundCampaignMigration.scanned, rows_needing_migration: outboundCampaignMigration.changed },
    outbound_calls: { scanned: outboundCallMigration.scanned, rows_needing_migration: outboundCallMigration.changed },
    crm_events: { scanned: crmMigration.scanned, rows_needing_migration: crmMigration.changed },
    audit_log: { scanned: auditMigration.scanned, rows_needing_migration: auditMigration.changed },
    tickets: { scanned: ticketMigration.scanned, rows_needing_migration: ticketMigration.changed },
    intake_records: { scanned: intakeMigration.scanned, rows_needing_migration: intakeMigration.changed },
    sessions: { scanned: sessionMigration.scanned, rows_needing_migration: sessionMigration.changed },
    call_transcripts: { scanned: transcriptMigration.scanned, rows_needing_migration: transcriptMigration.changed },
    batch_size: batchSize
  }));
  if (!apply) console.log("No rows were modified. Re-run with --apply --backup-confirmed only after taking and verifying a database backup.");
} finally {
  closeDb();
}
