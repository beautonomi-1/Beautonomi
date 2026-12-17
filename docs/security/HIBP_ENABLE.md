# Enable leaked-password protection (Supabase)

**Owner action.** Minimum password length stays **6** on both projects.

## Steps (staging then production)

1. Supabase Dashboard → project → **Authentication** → **Policies** (or **Passwords**).
2. Record current settings: minimum length, complexity, leaked-password toggle.
3. Enable **Prevent the use of leaked passwords** (Have I Been Pwned).
4. Leave minimum length at **6** and requirements empty unless product changes.
5. Re-run security advisor; `auth_leaked_password_protection` warning should disappear.

## Verify

- Staging: sign-up with a known breached password (e.g. `password123`) returns `weak_password`.
- App UI shows the user-facing message (web login modal, inline signup, mobile signup, `/api/me/password`).