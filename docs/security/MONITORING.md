# Security monitoring routes

| Signal | Source | Route to |
|--------|--------|----------|
| Admin sign-in new IP | Auth metrics / Sentry | On-call |
| Auth failure spike | `/api/auth/sign-in`, OTP | On-call |
| Webhook signature failures | Webhook routes | Integrations on-call |
| CSP violations | `csp_violation_report` (Sentry) | Web on-call |
| Advisor gate failure | CI `security-advisors` | Platform eng |
| Finance drift | `finance-drift.yml` | Finance on-call |

Configure Sentry alert rules and Slack routing for each row.