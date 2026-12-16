-- 10310_time_clock_hardening.sql
-- PIN fingerprint column, duplicate preflight, one open card per staff/provider.

ALTER TABLE public.provider_staff
  ADD COLUMN IF NOT EXISTS time_clock_pin_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS time_clock_pin_hash TEXT;

DO $$
DECLARE
  dup_pin_count INTEGER;
  dup_open_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO dup_pin_count
  FROM (
    SELECT provider_id, time_clock_pin
    FROM public.provider_staff
    WHERE time_clock_enabled IS TRUE
      AND time_clock_pin IS NOT NULL
      AND btrim(time_clock_pin) <> ''
    GROUP BY provider_id, time_clock_pin
    HAVING COUNT(*) > 1
  ) d;

  IF dup_pin_count > 0 THEN
    RAISE EXCEPTION
      'time_clock migration blocked: % duplicate active PIN(s) per provider. Resolve duplicates before applying.',
      dup_pin_count;
  END IF;

  SELECT COUNT(*) INTO dup_open_count
  FROM (
    SELECT staff_id, provider_id
    FROM public.staff_time_cards
    WHERE clock_out_time IS NULL
    GROUP BY staff_id, provider_id
    HAVING COUNT(*) > 1
  ) o;

  IF dup_open_count > 0 THEN
    RAISE EXCEPTION
      'time_clock migration blocked: % staff member(s) have multiple open time cards. Clock out or merge before applying.',
      dup_open_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_staff_unique_active_pin_fingerprint
  ON public.provider_staff (provider_id, time_clock_pin_fingerprint)
  WHERE time_clock_enabled IS TRUE
    AND time_clock_pin_fingerprint IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_time_cards_one_open_per_staff
  ON public.staff_time_cards (staff_id, provider_id)
  WHERE clock_out_time IS NULL;