-- Customer profiles: add the monthly room-package fields used by the deployed app.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.customer_meeting_room_packages
  ADD COLUMN IF NOT EXISTS is_subscription boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hours_per_day numeric(6,2),
  ADD COLUMN IF NOT EXISTS subscription_starts_on date,
  ADD COLUMN IF NOT EXISTS subscription_ends_on date;
COMMIT;
