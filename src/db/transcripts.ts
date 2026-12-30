import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type CallTranscript = {
  id: string;
  tenant_id: string;
  session_id: string;
  direction: string;
  from_number: string | null;
  to_number: string | null;
  recording_url: string | null;
  transcript: string;
  summary: string | null;
  language: string | null;
  consent_given: number;
  started_at: string;
  ended_at: string | null;
  created_at: string;
};

type TranscriptRow = CallTranscript;

function aad(column: string, id: string): string { return `call_transcripts.${column}:${id}`; }

function mapRow(row: TranscriptRow): CallTranscript {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, row.id)) : value;
  return {
    ...row,
    from_number: read("from_number", row.from_number),
    to_number: read("to_number", row.to_number),
    recording_url: read("recording_url", row.recording_url),
    transcript: read("transcript", row.transcript)!,
    summary: read("summary", row.summary),
  };
}

function stored(column: string, id: string, value: string | null): string | null {
  if (value === null) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}
export function startTranscript(input: {
  session_id: string;
  direction?: string;
  from_number?: string;
  to_number?: string;
  language?: string;
  consent_given?: boolean;
}): CallTranscript {
  const id = newId("tr");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO call_transcripts
       (id, tenant_id, session_id, direction, from_number, to_number, recording_url,
        transcript, summary, language, consent_given, started_at, ended_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, NULL, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.session_id,
      input.direction ?? "inbound",
      stored("from_number", id, input.from_number ?? null),
      stored("to_number", id, input.to_number ?? null),
      stored("transcript", id, "")!,
      input.language ?? "en",
      input.consent_given ? 1 : 0,
      ts,
      ts
    );
  return getTranscript(id)!;
}

export function appendTranscript(
  id: string,
  text: string,
  opts?: { summary?: string; recording_url?: string; end?: boolean }
): void {
  const rawRow = getDb()
    .prepare(
      "SELECT * FROM call_transcripts WHERE id = ? AND tenant_id = ?"
    )
    .get(id, getTenantId()) as TranscriptRow | undefined;
  if (!rawRow) return;
  const row = mapRow(rawRow);
  const transcript = row.transcript
    ? `${row.transcript}\n${text}`
    : text;
  const encryptedTranscript = stored("transcript", id, transcript);
  const encryptedSummary = opts?.summary === undefined ? null : stored("summary", id, opts.summary);
  const encryptedRecordingUrl = opts?.recording_url === undefined ? null : stored("recording_url", id, opts.recording_url);
  getDb()
    .prepare(
      `UPDATE call_transcripts SET
         transcript = ?,
         summary = COALESCE(?, summary),
         recording_url = COALESCE(?, recording_url),
         ended_at = CASE WHEN ? THEN ? ELSE ended_at END
       WHERE id = ? AND tenant_id = ?`
    )
    .run(
      encryptedTranscript,
      encryptedSummary,
      encryptedRecordingUrl,
      opts?.end ? 1 : 0,
      opts?.end ? nowIso() : null,
      id,
      getTenantId()
    );
}

export function listTranscripts(limit = 50): CallTranscript[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM call_transcripts WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(getTenantId(), limit) as TranscriptRow[];
  return rows.map(mapRow);
}

export function getTranscript(id: string): CallTranscript | null {
  const row = getDb()
    .prepare("SELECT * FROM call_transcripts WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as TranscriptRow | undefined;
  return row ? mapRow(row) : null;
}
