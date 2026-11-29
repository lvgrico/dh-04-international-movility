-- Evaluation 4 migration 3: notice delivery and acknowledgement per student (CR-04-BR-06), review before resuming
-- after a suspension is lifted (CR-04-BR-08). Applied after e4-002 by `npm run db:upgrade`. Idempotent.
-- Existing outbox events keep NULL delivered_at / last_error (their state column already says whether they were delivered).
BEGIN;

ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS last_error text;

ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS notice_event_id bigint REFERENCES outbox_event(event_id);
ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS reviewed_by text;
ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS review_note text;
ALTER TABLE affected_application ADD COLUMN IF NOT EXISTS review_checks jsonb;

COMMIT;
