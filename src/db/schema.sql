PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  phone TEXT NOT NULL,
  phone_digits TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  email_lookup TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  fields TEXT NOT NULL DEFAULT '{}',
  lead_score INTEGER,
  preferred_language TEXT DEFAULT 'en',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_tenant_phone ON contacts(tenant_id, phone_digits);
CREATE INDEX IF NOT EXISTS idx_contacts_email_lookup ON contacts(tenant_id, email_lookup);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  service_id TEXT NOT NULL,
  location_id TEXT,
  provider_id TEXT,
  start_iso TEXT NOT NULL,
  end_iso TEXT NOT NULL,
  contact_id TEXT,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  contact_phone_lookup TEXT,
  contact_email TEXT,
  notes TEXT,
  status TEXT NOT NULL CHECK (status IN ('booked', 'canceled', 'completed', 'no_show', 'confirmed')),
  reminder_sent_at TEXT,
  confirm_sent_at TEXT,
  confirmed_at TEXT,
  review_sent_at TEXT,
  external_event_id TEXT,
  deposit_status TEXT,
  deposit_required INTEGER NOT NULL DEFAULT 0,
  deposit_url TEXT,
  deposit_session_id TEXT,
  deposit_paid_at TEXT,
  deposit_amount_cents INTEGER,
  deposit_currency TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

CREATE INDEX IF NOT EXISTS idx_appointments_tenant_start ON appointments(tenant_id, start_iso);
CREATE INDEX IF NOT EXISTS idx_appointments_phone_lookup ON appointments(tenant_id, contact_phone_lookup);
CREATE INDEX IF NOT EXISTS idx_appointments_status ON appointments(status);
CREATE INDEX IF NOT EXISTS idx_appointments_reminder ON appointments(tenant_id, status, reminder_sent_at, start_iso);
CREATE INDEX IF NOT EXISTS idx_appointments_location ON appointments(tenant_id, location_id, start_iso);

CREATE TABLE IF NOT EXISTS waitlist (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  contact_id TEXT,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  contact_phone_lookup TEXT,
  contact_email TEXT,
  service_id TEXT NOT NULL,
  location_id TEXT,
  preferred_window_start TEXT,
  preferred_window_end TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'offered', 'booked', 'expired', 'canceled')),
  offered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_waitlist_active ON waitlist(tenant_id, status, service_id);
CREATE INDEX IF NOT EXISTS idx_waitlist_phone_lookup ON waitlist(tenant_id, contact_phone_lookup, status);

CREATE TABLE IF NOT EXISTS intake_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  contact_id TEXT,
  appointment_id TEXT,
  payer_name TEXT,
  member_id TEXT,
  group_number TEXT,
  reason_for_visit TEXT,
  allergies TEXT,
  medications TEXT,
  consent_recorded INTEGER NOT NULL DEFAULT 0,
  raw_fields TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intake_contact ON intake_records(tenant_id, contact_id);

CREATE TABLE IF NOT EXISTS call_transcripts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  session_id TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'inbound',
  from_number TEXT,
  to_number TEXT,
  recording_url TEXT,
  transcript TEXT NOT NULL DEFAULT '',
  summary TEXT,
  language TEXT DEFAULT 'en',
  consent_given INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_transcripts_session ON call_transcripts(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_created ON call_transcripts(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  contact_id TEXT,
  contact_phone TEXT,
  contact_name TEXT,
  source TEXT NOT NULL DEFAULT 'voicemail',
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'closed')),
  assigned_staff_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(tenant_id, status, created_at);

CREATE TABLE IF NOT EXISTS faq_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  language TEXT NOT NULL DEFAULT 'en',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_faq_tenant ON faq_entries(tenant_id, active, language);

CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  event TEXT NOT NULL,
  target_url TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  response_code INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  locked_at TEXT,
  locked_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbound_webhooks_status ON outbound_webhooks(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_outbound_webhooks_due ON outbound_webhooks(tenant_id, status, next_attempt_at);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  key_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'operator', 'readonly')),
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

CREATE TABLE IF NOT EXISTS crm_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  contact_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  summary TEXT NOT NULL,
  next_action TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

CREATE INDEX IF NOT EXISTS idx_crm_events_contact ON crm_events(contact_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  messages TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant ON sessions(tenant_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  action TEXT NOT NULL,
  actor TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbound_campaigns (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  name TEXT NOT NULL,
  script TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'done')),
  target_filter TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbound_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'northline',
  campaign_id TEXT NOT NULL,
  contact_id TEXT,
  contact_phone TEXT NOT NULL,
  contact_name TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'dialing', 'completed', 'failed', 'skipped')),
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbound_calls_campaign ON outbound_calls(tenant_id, campaign_id, status);


-- Stripe webhook event IDs are retained for idempotent settlement processing.
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  stripe_event_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_tenant
  ON payment_webhook_events(tenant_id, received_at);

-- Shared rate-limit counters prevent per-process bypasses on a single host.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_reset ON rate_limit_buckets(reset_at);

-- Cross-process leases for session turns and scheduled jobs. Leases are
-- renewed by owners and can be reclaimed after expiry if a process crashes.
CREATE TABLE IF NOT EXISTS distributed_locks (
  tenant_id TEXT NOT NULL,
  lock_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, lock_key)
);
CREATE INDEX IF NOT EXISTS idx_distributed_locks_expiry
  ON distributed_locks(expires_at);

-- Explicit, provider-scoped recording notice decisions. A pending or denied
-- decision never authorizes transcript/recording persistence or call processing.
CREATE TABLE IF NOT EXISTS call_consents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'granted', 'denied')),
  notice_version TEXT NOT NULL,
  decided_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, session_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_call_consents_expiry
  ON call_consents(tenant_id, expires_at);

-- Short-lived, session-bound caller verification challenges. Only HMAC digests
-- are persisted; raw OTP values and phone numbers are never stored here.
CREATE TABLE IF NOT EXISTS caller_verifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  phone_lookup TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  verified_at TEXT,
  verified_expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_caller_verifications_lookup
  ON caller_verifications(tenant_id, session_id, phone_lookup, created_at);
CREATE INDEX IF NOT EXISTS idx_caller_verifications_expiry
  ON caller_verifications(tenant_id, expires_at, consumed_at);
