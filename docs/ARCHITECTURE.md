# Architecture (v2.1)

```
Client / Vapi / Retell / Twilio
        │
        ▼
   Hono HTTP server
   • tenant middleware (X-Tenant-Id)
   • CORS · body limit · rate limit · API key
        │
        ├─ /chat · /prompt · /config
        ├─ /admin/*  (appointments, contacts, audit, jobs)
        ├─ /webhook/{vapi,retell,twilio,inbound}
        └─ tools/handler (Zod)
                │
                ▼
        services: calendar (timezone hours) · crm · messaging · call-control
                │
                ▼
        SQLite WAL — tenant_id on all rows
        + job_runs · reminder_sent_at · audit_log
```

## Slot generation

`src/lib/hours.ts` parses `business.hours`, resolves wall times in `business.timezone` via `Intl`, and yields free slots that pass conflict checks.

## Jobs

- API process ticks every `JOB_INTERVAL_MS` (default 15m): reminders + no-show sweep per tenant
- Or dedicated: `npm run jobs`

## Eval

`scripts/eval-runner.ts` loads `evals/cases.yaml`. Heuristic mode is free; `EVAL_MODE=live` exercises the real tool loop.
