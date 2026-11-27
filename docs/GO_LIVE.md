# Go-live checklist

## 1. Environment

- [ ] `NODE_ENV=production`
- [ ] Strong `API_KEYS` (long random, rotate quarterly)
- [ ] Real `OPENAI_API_KEY`
- [ ] `PUBLIC_BASE_URL=https://your-domain` (HTTPS)
- [ ] `CORS_ORIGINS` limited to your admin UI only
- [ ] Persistent volume for `DATABASE_PATH`

## 2. Tenant config

- [ ] `config/tenants/{id}.yaml` hours, services, staff, greeting correct
- [ ] Timezone matches the practice
- [ ] Disqualifiers / urgent rules reviewed by owner

## 3. Integrations (pick what the client needs)

- [ ] **Telephony**: Vapi *or* Retell *or* Twilio Voice webhook pointed at HTTPS
- [ ] Webhook secrets set (`VAPI_WEBHOOK_SECRET` / Retell / Twilio auth token)
- [ ] **SMS**: Twilio from a verified number (TCPA/consent posture agreed)
- [ ] **Email**: `EMAIL_FROM` + Resend or Postmark
- [ ] **Google Calendar**: calendar shared to service account; test book appears

## 4. Verification

```bash
curl -s https://YOUR_HOST/health
curl -s https://YOUR_HOST/ready
curl -s -H "x-api-key: $API_KEY" https://YOUR_HOST/admin/integrations
curl -s -H "x-api-key: $API_KEY" https://YOUR_HOST/admin/metrics
npm test
EVAL_MODE=live npm run eval   # with real OPENAI_API_KEY
```

- [ ] Place a real test call: book → confirm SMS/email → see GCal event → cancel
- [ ] Emergency script: agent directs to emergency services
- [ ] Transfer to a real staff line works

## 5. Ops

- [ ] `npm run jobs` or rely on API job interval
- [ ] Log drain / host monitoring
- [ ] Backup SQLite daily (or move to managed DB later)
- [ ] Owner knows how to cancel via `/admin` or you

## Out of scope until paid

HIPAA BAA packaging, multi-region HA, custom admin UI, outbound sales dialer.
