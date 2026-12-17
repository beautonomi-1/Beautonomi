# Backup and point-in-time recovery

## Owner verification

1. Supabase **production** → **Database** → confirm **Point in time recovery** enabled.
2. Note retention window and region.
3. Quarterly: restore to a **scratch project** or branch; record elapsed time and RTO.
4. Document who approves prod restore and communication plan.

## App layer

- Migrations are versioned in `supabase/migrations/`.
- Do not rely on client-side state for financial truth; ledger tables are source of truth.