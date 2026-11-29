-- Evaluation 4 migration 2: alternative applications (CR-04-BR-04, BR-05). Applied after e4-001 by `npm run db:upgrade`.
-- Idempotent. Existing applications are not alternatives: the new columns stay NULL / false for them.
BEGIN;

ALTER TABLE application ADD COLUMN IF NOT EXISTS alternative_of_application_id text REFERENCES application(application_id);
ALTER TABLE application ADD COLUMN IF NOT EXISTS origin_disruption_id text;
ALTER TABLE application ADD COLUMN IF NOT EXISTS priority_review boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'application_origin_disruption_id_fkey') THEN
    ALTER TABLE application ADD CONSTRAINT application_origin_disruption_id_fkey
      FOREIGN KEY (origin_disruption_id) REFERENCES disruption(disruption_id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS application_alternative_of_idx ON application(alternative_of_application_id) WHERE alternative_of_application_id IS NOT NULL;

COMMIT;
