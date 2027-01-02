# AEGIS Voice Receptionist

**v2.4.1** — production-oriented AI receptionist for clinics and multi-location service businesses.

## What you get

- Text agent: check availability, book, reschedule, cancel and qualify; ElevenLabs voice tools currently cover service/availability/FAQ/location lookup and new bookings for non-healthcare tenants. Existing-record voice actions and native transfer still require verification
- SQLite data layer (appointments, contacts, waitlist, intake, tickets, transcripts, FAQ)
- Timezone-correct availability
- Google / Microsoft Calendar sync; Calendly availability hint is read-only
- SMS + email confirmations; YES/NO SMS replies; review requests
- Waitlist fill on cancel
- Multi-location + staff routing (service / language / VIP)
- Deposit-required bookings use Stripe Checkout plus a signed, idempotent settlement webhook; static templates are informational only and refunds are not implemented
- Persistent outbound webhook outbox (Zapier/Make) with bounded retries, atomic worker leases and stable delivery IDs; delivery is at-least-once, so receivers should deduplicate by `X-Aegis-Event-Id`
- SQLite-backed cross-process leases for session turns and scheduled jobs, plus persistent tenant-scoped API rate limits (same-host/local-database deployment)
- Role-based API keys
- Owner **dashboard** + **test chat** in the browser
- Twilio inbound recording disclosure with explicit DTMF consent gate before AEGIS processes speech (provider-level recording settings remain separate)
- Jobs: reminders, no-shows, reviews, retention
- Docker, CI, eval harness, go-live checklist

## Run locally

```bash
cp config/env.example .env
# Install Ollama, then pull the default free local model:
ollama pull qwen2.5:7b
# Set a strong API_KEYS value in .env. Local Ollama needs no model API key.

npm install
npm run ci
npm run go-live-check
npm run dev
```

AEGIS defaults to **local Ollama inference** (`qwen2.5:7b`) through its OpenAI-compatible chat-completions endpoint. This avoids per-token hosted-model charges; inference runs on your own machine/server and uses its CPU/RAM/GPU. Live model evaluations are opt-in with `EVAL_MODE=live` and require the configured model server to be reachable. For Docker, set `LLM_BASE_URL=http://host.docker.internal:11434/v1` in `.env` and make the Ollama host reachable only on a trusted private network.

For the preferred **ElevenLabs Agents + free local Ollama** voice architecture, see docs/ELEVENLABS_OLLAMA.md. AEGIS exposes a dedicated bearer-key-protected streaming gateway; do not expose Ollama directly to the public internet.

Open:

| URL | Purpose |
|-----|---------|
| http://localhost:3000/admin/dashboard | Owner metrics & tables |
| http://localhost:3000/app | Test chat with the agent |
| http://localhost:3000/health | Liveness |
| http://localhost:3000/ready | Readiness |

Paste your `API_KEYS` value into the dashboard/chat key field.

## Docker

```bash
docker compose up --build -d
```

## Production

See `docs/GO_LIVE.md`. This build is not currently production-certified for healthcare/PHI workloads. Application-level field encryption covers mapped data in 13 tables, but production legacy migration, backup/restore verification, protected retention, provider-side recording consent (ElevenLabs recording must remain disabled until independently configured), residual export/log review and provider processing have not been verified. SQLite cross-process leases require all app processes to share one local database file on the same host; multi-host/network-filesystem deployment is not supported. Sensitive intake writes remain disabled. Deposit settlement has not been live-tested and paid-deposit refunds are not supported. Do not process PHI with this build.

Before any production use, you still need:

1. HTTPS host + persistent volume for SQLite  
2. Reachable local Ollama model server + strong `API_KEYS`  
3. ElevenLabs Agents configured with the authenticated AEGIS custom-LLM gateway and a supported phone/SIP connection; legacy provider webhooks still require their own signing secrets  
4. Optional Twilio SMS, email, calendar, Stripe  

## License

Private. Adapt for your practice or agency clients.
