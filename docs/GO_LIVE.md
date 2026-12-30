# Go-live checklist

## Current release gate

The current build is **not production-certified for healthcare/PHI workloads**. Do not use it to store or process patient health information.

The following capabilities remain unsupported and must not be represented as working:

- Field-level encryption and key management/rotation for patient, appointment, session and intake data.
- Sensitive intake writes (disabled in the tool handler).
- Recording notice/consent enforcement in provider call flows.
- ElevenLabs native call transfer must be configured and live-tested before it is treated as supported; the AEGIS fallback transfer handler remains unavailable.
- Verified payment webhook settlement and reconciliation.
- Provider-to-tenant routing for multi-tenant telephony webhooks.
- Durable outbound webhook retry/idempotency and cross-process job locking.

The go-live checker intentionally fails when these requirements apply. Do not bypass it by changing compliance flags or removing configured transfer/deposit requirements.

## 1. Environment

- [ ] `NODE_ENV=production`
- [ ] Local Ollama installed with the configured model pulled and reachable from the application host; no hosted-model API key is needed for this default path
- [ ] For ElevenLabs, configure ELEVENLABS_LLM_API_KEY (32+ random characters) and ELEVENLABS_AGENT_ID; configure the agent Custom LLM URL as https://YOUR_HOST/elevenlabs/v1/chat/completions and store the same secret in ElevenLabs
- [ ] If intentionally using `LLM_PROVIDER=openai-compatible`, set `LLM_API_KEY` and confirm provider pricing before enabling it
- [ ] Strong `API_KEYS` (long random, rotate quarterly)
- [ ] The configured local Ollama model is available to the application; no hosted LLM key is needed for the default setup
- [ ] `PUBLIC_BASE_URL=https://your-domain` (HTTPS)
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
- [ ] **Transfer**: configure ElevenLabs native transfer_to_number rules for approved staff destinations and complete a real transfer test before setting ELEVENLABS_TRANSFER_CONFIGURED=true
- [ ] Legacy Vapi, Retell or Twilio webhooks must still have their provider signature secrets configured when used
- [ ] **SMS**: Twilio from a verified number; review opt-in/opt-out and applicable consent requirements
- [ ] **Email**: `EMAIL_FROM` + Resend or Postmark
- [ ] **Google Calendar**: calendar shared to service account; test create/update/delete and failure handling
- [ ] **Payments**: do not require deposits until a verified payment webhook and settlement reconciliation are implemented
- [ ] **Human handoff**: do not configure transferable staff until provider-specific handoff is implemented and tested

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
- [ ] Monitor webhook delivery failures; retries are not durable in this build
- [ ] Run a single server instance only; its embedded scheduler already runs jobs. Do not also run the standalone jobs worker or additional server replicas until cross-process job/session coordination is implemented
- [ ] Define data retention and deletion for every stored data category

## Explicitly unsupported

- Healthcare/PHI processing without field-level encryption, protected retention and required contractual safeguards.
- Recording consent enforcement.
- Provider call transfer/handoff.
- Payment settlement reconciliation.
- Multi-tenant telephony routing.
- Outbound campaign dispatch.
