# Secrets register

| Secret | Where stored | Owner | Rotation cadence | Notes |
|--------|----------------|-------|------------------|-------|
| `SUPABASE_SERVICE_ROLE_KEY` | Vercel (web), GitHub Actions (e2e/load) | Platform eng | 90d | Crown jewel; never client-side |
| `SUPABASE_ACCESS_TOKEN` | GitHub Actions | Platform eng | 90d | CI advisors only |
| `CRON_SECRET` | Vercel | Platform eng | 90d | All `/api/cron/*` |
| Paystack / Stripe / Flutterwave keys | Vercel, integration vault | Finance ops | Per provider policy | |
| Apple IAP / App Store Connect | Vercel, admin settings | Mobile lead | Annual | |
| Twilio / WASender | Vercel, DB integration rows | Messaging | 90d | OAuth tokens per Salesloft-style risk |
| Zoho / Didit / Rendobar / Bob Go | Vercel / DB | Integrations | 90d | |
| `VERCEL_*` deploy hooks | GitHub Actions | DevOps | On compromise | |
| Slack webhooks | GitHub / Vercel | DevOps | On compromise | |

Update **last rotated** column in your password manager or ITSM when values change.