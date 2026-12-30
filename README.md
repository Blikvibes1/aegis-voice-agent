# AEGIS Voice Receptionist

**v2.4.1** — production-oriented AI receptionist for clinics and multi-location service businesses.

## What you get

- Voice/text agent: check availability, book, reschedule, cancel and qualify (provider handoff is not implemented)
- SQLite data layer (appointments, contacts, waitlist, intake, tickets, transcripts, FAQ)
- Timezone-correct availability
- Google / Microsoft Calendar sync; Calendly availability hint is read-only
- SMS + email confirmations; YES/NO SMS replies; review requests
- Waitlist fill on cancel
- Multi-location + staff routing (service / language / VIP)
- Deposit-link generation (Stripe or template); payment settlement/reconciliation is not implemented
- Best-effort outbound webhooks (Zapier/Make); durable retries/idempotency are not implemented
- Role-based API keys
- Owner **dashboard** + **test chat** in the browser
- Jobs: reminders, no-shows, reviews, retention
- Docker, CI, eval harness, go-live checklist

## Run locally

```bash
cp config/env.example .env
# Set OPENAI_API_KEY and API_KEYS

npm install
npm run ci
npm run go-live-check
npm run dev
```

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

See `docs/GO_LIVE.md`. This build is not currently production-certified for healthcare/PHI workloads. Sensitive intake writes are disabled, and healthcare session/contact/appointment data is not field-level encrypted. Do not process PHI with this build.

Before any production use, you still need:

1. HTTPS host + persistent volume for SQLite  
2. Real `OPENAI_API_KEY` + strong `API_KEYS`  
3. One telephony provider with its webhook signing secret configured  
4. Optional Twilio SMS, email, calendar, Stripe  

## License

Private. Adapt for your practice or agency clients.
