# Security incident runbook

## Roles

- **Incident lead:** on-call engineer
- **Comms:** product / legal for POPIA notifications
- **Executive:** approve customer notification

## Immediate (0–2h)

1. Triage severity (credential leak, data exposure, payment fraud, availability).
2. Revoke compromised keys (start with `SUPABASE_SERVICE_ROLE_KEY`, payment keys, webhook secrets).
3. Force session invalidation: rotate Supabase JWT secret only if broad account compromise; else admin `signOut` per user.
4. Preserve logs (Sentry, Vercel, Supabase audit).

## POPIA breach notification

- Assess whether personal information was accessed or acquired.
- If required, notify the Information Regulator and affected data subjects per legal counsel timeline.

## Recovery

- Deploy fixes; re-run security advisor and anon REST probes.
- Post-incident review within 5 business days.