# Go-live checklist

## Current release gate

The current build is **not production-certified for healthcare/PHI workloads**. Do not use it to store or process patient health information.

The following release limitations remain and must not be represented as fully supported:

- Production PHI release: application-level field encryption now covers mapped fields in 13 tables, but production legacy migration, backup/restore verification, protected retention, key recovery/rotation rehearsal, residual export/log paths and provider processing have not been independently verified.
- Sensitive intake writes (disabled in the tool handler).
- Recording consent is enforced for the Twilio inbound voice bridge before AEGIS processes caller speech. ElevenLabs platform recording remains outside AEGIS control; disable ElevenLabs recording unless its own provider-side consent flow is configured and live-tested. Other providers are not covered by the Twilio gate.
- ElevenLabs native call transfer must be configured and live-tested before it is treated as supported; the AEGIS fallback transfer handler remains unavailable.
- Live Stripe settlement and refund reconciliation still require staging verification; the signed, idempotent Checkout webhook is implemented, but no real Stripe payment has been processed.
- Provider-to-tenant routing for multi-tenant telephony webhooks.
- SQLite-backed leases now coordinate session turns and scheduled reminder/review/retention jobs across processes sharing the same local database file. Multi-host coordination and SQLite on network filesystems are not supported; use a single host/local persistent volume.

The go-live checker intentionally fails when these requirements apply. Do not bypass it by changing compliance flags or removing configured transfer/deposit requirements.

## 1. Environment

- [ ] `NODE_ENV=production`
- [ ] For ElevenLabs, configure separate 32+ character ELEVENLABS_LLM_API_KEY and ELEVENLABS_TOOLS_API_KEY secrets plus ELEVENLABS_AGENT_ID; configure the agent Custom LLM URL as https://YOUR_HOST/elevenlabs/v1/chat/completions and store the same secret in ElevenLabs
- [ ] Strong `API_KEYS` (long random, rotate quarterly)
- [ ] The configured local Ollama model is available to the application; no hosted LLM key is needed for the default setup
- [ ] `PUBLIC_BASE_URL=https://your-domain` (HTTPS)
- [ ] For inbound ElevenLabs caller verification, set a random 32+ character `CALLER_OTP_SECRET` and configure Twilio account SID, auth token and verified from-number; SMS charges may apply
- [ ] `CORS_ORIGINS` limited to your admin UI only
- [ ] Persistent volume for `DATABASE_PATH`
- [ ] Configure `ELEVENLABS_LLM_API_KEY` for the ElevenLabs custom-LLM gateway; if using legacy Vapi, Retell or Twilio webhooks, configure their provider signing secret too

## 2. Tenant config

- [ ] `config/tenants/{id}.yaml` or `.yml` hours, services, staff and greeting correct
- [ ] Timezone matches the practice
- [ ] Disqualifiers / urgent rules reviewed by owner
- [ ] Do not configure multiple tenants until provider-to-tenant webhook routing is implemented and verified

## 3. Integrations

- [ ] **Voice platform**: configure ElevenLabs Agents with the AEGIS custom-LLM gateway and a supported phone/SIP integration; test inbound calls end-to-end
- [ ] **ElevenLabs recording**: keep provider-side call recording disabled unless the ElevenLabs agent's native consent behavior has been separately configured and live-tested; AEGIS cannot set or verify this platform toggle
- [ ] **Transfer**: configure ElevenLabs native transfer_to_number rules for approved staff destinations and complete a real transfer test before setting ELEVENLABS_TRANSFER_CONFIGURED=true
- [ ] Legacy Vapi, Retell or Twilio webhooks must still have their provider signature secrets configured when used
- [ ] **SMS**: Twilio from a verified number; review opt-in/opt-out and applicable consent requirements
- [ ] **Caller verification**: configure the inbound-only OTP webhook tools using `system__caller_id` and `system__conversation_id`; complete a real SMS and protected-record test. Do not use these bindings for outbound calls.
- [ ] **Email**: `EMAIL_FROM` + Resend or Postmark
- [ ] **Google Calendar**: calendar shared to service account; test create/update/delete and failure handling
- [ ] **Payments**: for required deposits configure both `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; point Stripe Checkout events to `POST /webhook/stripe`; test paid, unpaid, failed, expired, duplicate and amount/currency-mismatch events in staging. Static payment-link templates do not verify settlement.
- [ ] **Human handoff**: configure only approved staff destinations in ElevenLabs native transfer; retain a successful live transfer test before setting ELEVENLABS_TRANSFER_CONFIGURED=true

## 4. Verification

- [ ] `npm ci`
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run go-live-check` (must pass for the exact production configuration)
- [ ] Run live model evaluation with `EVAL_MODE=live` against the configured model endpoint; heuristic mode does not verify behavior
- [ ] Test provider webhook signatures using real provider test requests
- [ ] Test booking, rescheduling, cancellation and calendar failure paths in a staging environment
- [ ] Confirm backup and restore of the persistent database volume

## 5. Operations

- [ ] Log drain and host monitoring
- [ ] Backup SQLite daily and test restoration
- [ ] Monitor outbound webhook retry/dead-letter status; receivers should deduplicate the stable `X-Aegis-Event-Id` header because delivery is at-least-once
- [ ] Set `OUTBOUND_WEBHOOK_RETENTION_DAYS` to the approved retention period (default 90 days); delivered/dead-letter history is purged after this period, while queued/retry rows are preserved
- [ ] Keep all processes using the SQLite database on one host and the same local persistent volume. The server and standalone jobs worker may run together because scheduled jobs and session turns now use SQLite leases; do not mount the WAL database over a network filesystem or run multiple hosts against it.
- [ ] Define data retention and deletion for every stored data category

## Explicitly unsupported

- Healthcare/PHI processing until production migration, backup/restore, protected retention, consent, residual data-path review, provider processing and required contractual safeguards are verified.
- ElevenLabs platform recording consent enforcement; keep recording disabled until provider-side consent is separately configured and live-tested. Twilio inbound AEGIS call processing is gated by DTMF consent, but this does not control external Twilio Console recording policies or other providers.
- Direct AEGIS fallback transfer_call handling; ElevenLabs native transfer is supported only after configuration and a successful live test.
- Refund processing/reconciliation for deposit-paid appointments. AEGIS currently blocks cancellation of a paid-deposit appointment until a refund workflow is implemented.
- Multi-tenant telephony routing.
- Outbound campaign dispatch.
