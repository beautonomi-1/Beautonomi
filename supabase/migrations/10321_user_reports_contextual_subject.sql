-- Safety reports can name a booking, a message, or a person who was not matched
-- to an account. reported_user_id stays null until trust & safety links them.

ALTER TABLE public.user_reports
  ALTER COLUMN reported_user_id DROP NOT NULL;

ALTER TABLE public.user_reports
  DROP CONSTRAINT IF EXISTS user_reports_not_self;

ALTER TABLE public.user_reports
  ADD CONSTRAINT user_reports_not_self
  CHECK (reported_user_id IS NULL OR reporter_id <> reported_user_id);

ALTER TABLE public.user_reports
  ADD COLUMN IF NOT EXISTS reason_code TEXT,
  ADD COLUMN IF NOT EXISTS identity_source TEXT,
  ADD COLUMN IF NOT EXISTS subject_name TEXT,
  ADD COLUMN IF NOT EXISTS subject_detail TEXT,
  ADD COLUMN IF NOT EXISTS conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL;

ALTER TABLE public.user_reports
  DROP CONSTRAINT IF EXISTS user_reports_reason_code_check;

ALTER TABLE public.user_reports
  ADD CONSTRAINT user_reports_reason_code_check
  CHECK (
    reason_code IS NULL
    OR reason_code IN ('harassment', 'threats', 'scam', 'no_show_or_payment', 'other')
  );

ALTER TABLE public.user_reports
  DROP CONSTRAINT IF EXISTS user_reports_identity_source_check;

ALTER TABLE public.user_reports
  ADD CONSTRAINT user_reports_identity_source_check
  CHECK (
    identity_source IS NULL
    OR identity_source IN ('booking', 'conversation', 'name_only')
  );

ALTER TABLE public.user_reports
  DROP CONSTRAINT IF EXISTS user_reports_contextual_reason_check;

ALTER TABLE public.user_reports
  ADD CONSTRAINT user_reports_contextual_reason_check
  CHECK (
    identity_source IS NULL
    OR reason_code IN ('harassment', 'threats', 'scam', 'no_show_or_payment', 'other')
  );

ALTER TABLE public.user_reports
  DROP CONSTRAINT IF EXISTS user_reports_subject_present;

ALTER TABLE public.user_reports
  ADD CONSTRAINT user_reports_subject_present
  CHECK (
    reported_user_id IS NOT NULL
    OR (
      identity_source = 'name_only'
      AND char_length(trim(coalesce(subject_name, ''))) >= 2
      AND char_length(trim(coalesce(subject_detail, ''))) >= 2
    )
  );

CREATE INDEX IF NOT EXISTS idx_user_reports_unmatched
  ON public.user_reports (tenant_id, created_at DESC)
  WHERE reported_user_id IS NULL;

COMMENT ON COLUMN public.user_reports.identity_source IS
  'How the reporter identified the person: booking, conversation, or name_only when no account was matched.';
COMMENT ON COLUMN public.user_reports.subject_name IS
  'Name the reporter would recognise: salon, client, or the name they typed.';
COMMENT ON COLUMN public.user_reports.subject_detail IS
  'Booking, message, or free-text place and time used to find an unmatched person.';
