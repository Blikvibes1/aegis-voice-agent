# AEGIS Voice Receptionist

**v2.4.1** — production-oriented AI receptionist for clinics and multi-location service businesses.

## What you get

- Voice/text agent: book, reschedule, cancel, qualify, transfer
- SQLite data layer (appointments, contacts, waitlist, intake, tickets, transcripts, FAQ)
- Timezone-correct availability
- Optional Google / Microsoft / Calendly calendar sync
- SMS + email confirmations; YES/NO SMS replies; review requests
- Waitlist fill on cancel
- Multi-location + staff routing (service / language / VIP)
- Deposit links (Stripe or template)
- Outbound webhooks (Zapier/Make)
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

See `docs/GO_LIVE.md`. You still need:

1. HTTPS host + persistent volume for SQLite  
2. Real `OPENAI_API_KEY` + strong `API_KEYS`  
3. One telephony webhook (Vapi, Retell, or Twilio)  
4. Optional Twilio SMS, email, calendar, Stripe  

## License

Private. Adapt for your practice or agency clients.
