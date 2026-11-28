-- Evaluation 4 migration: upgrades an Evaluation 3 database (tag evaluation-3) IN PLACE, keeping its data.
-- Run with `npm run db:upgrade`. Idempotent: running it again changes nothing.
-- A fresh install does not need it: `npm run db:reset` applies db/schema.sql, which already contains all of this.
-- tests/migration.test.ts checks that "E3 database + this migration" has the same structure as a fresh install.
BEGIN;

-- ---- Structure ---------------------------------------------------------------------------------------------
-- CR-04: a disruption may be scoped by partner
ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS partner_id text;
-- BR-02 / L-3: required documents are part of the (immutable) requirement version
ALTER TABLE requirement_version ADD COLUMN IF NOT EXISTS required_document_types text[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS document_version (
  document_id    text PRIMARY KEY,
  application_id text NOT NULL REFERENCES application(application_id),
  document_type  text NOT NULL,
  version_no     int  NOT NULL,
  file_name      text NOT NULL,
  sha256         text NOT NULL,
  size_bytes     int  NOT NULL CHECK (size_bytes > 0),
  expires_on     date,
  status         text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','ACCEPTED','REJECTED')),
  uploaded_by    text NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  reviewed_by    text,
  reviewed_at    timestamptz,
  review_reason  text,
  UNIQUE (application_id, document_type, version_no),
  CHECK (status <> 'REJECTED' OR review_reason IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS disruption (
  disruption_id            text PRIMARY KEY,
  source_event_id          text NOT NULL UNIQUE,
  disruption_type          text NOT NULL CHECK (disruption_type IN
    ('SUSPENDED','CANCELLED','NOMINATIONS_SUSPENDED','VIRTUAL_ONLY','DEPARTURE_POSTPONED')),
  scope_partner_id         text,
  scope_opportunity_id     text REFERENCES opportunity(opportunity_id),
  scope_academic_period    text,
  reason_category          text NOT NULL,
  internal_notes           text,
  student_message          text NOT NULL,
  new_applications_allowed boolean NOT NULL,
  new_nominations_allowed  boolean NOT NULL,
  effective_at             timestamptz NOT NULL,
  expected_review_date     date,
  status                   text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','LIFTED')),
  registered_by            text NOT NULL,
  registered_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (scope_partner_id IS NOT NULL OR scope_opportunity_id IS NOT NULL OR scope_academic_period IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS disruption_status_change (
  change_id     bigserial PRIMARY KEY,
  disruption_id text NOT NULL REFERENCES disruption(disruption_id),
  from_status   text,
  to_status     text NOT NULL,
  effective_at  timestamptz NOT NULL,
  changed_by    text NOT NULL,
  reason        text,
  changed_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS affected_application (
  disruption_id      text NOT NULL REFERENCES disruption(disruption_id),
  application_id     text NOT NULL REFERENCES application(application_id),
  stage_at_impact    text NOT NULL CHECK (stage_at_impact IN ('DRAFT','IN_REVIEW','READY_FOR_NOMINATION','NOMINATED','ADMITTED','ACCEPTED')),
  handling_status    text NOT NULL DEFAULT 'ON_HOLD' CHECK (handling_status IN ('ON_HOLD','OPTION_RECORDED','REVIEW_REQUIRED','RESOLVED')),
  student_option     text CHECK (student_option IN ('WAIT','ALTERNATIVE','POSTPONE','VIRTUAL','WITHDRAW')),
  option_note        text,
  option_recorded_by text,
  option_recorded_at timestamptz,
  affected_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz,
  PRIMARY KEY (disruption_id, application_id)
);
CREATE INDEX IF NOT EXISTS affected_application_app_idx ON affected_application(application_id) WHERE handling_status <> 'RESOLVED';

-- Simulator switches (simulation only, L-8)
CREATE TABLE IF NOT EXISTS sim_state (
  key        text PRIMARY KEY CHECK (key IN ('sis_mode','notifier_failing')),
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Data adaptation ---------------------------------------------------------------------------------------
-- 1. Existing opportunities get NO required documents (the column default '{}'): they were published without them,
--    and adding requirements now would be a material change (E2-ADR-010), not a migration.
-- 2. Existing applications, nominations, acceptances and audit rows are not touched: no application is
--    "affected" until a notice is registered after the upgrade.
-- 3. Partner reference for the synthetic seed opportunities. Any other existing opportunity keeps partner_id NULL:
--    a partner-scoped notice does not reach it until the coordinator records its partner (find them with
--    `SELECT opportunity_id FROM opportunity WHERE partner_id IS NULL`); notices scoped by opportunity or period do.
UPDATE opportunity o SET partner_id = v.partner_id
  FROM (VALUES ('OPP-2027-01','PARTNER-LATAM-003'), ('OPP-2027-02','PARTNER-EU-018'), ('OPP-2027-03','PARTNER-EU-022')) AS v(opportunity_id, partner_id)
 WHERE o.opportunity_id = v.opportunity_id AND o.partner_id IS NULL;
-- 4. The synthetic mobility coordinators may register notices (permission disruption.manage).
UPDATE app_user SET permissions = array_append(permissions, 'disruption.manage')
 WHERE subject IN ('coord-01','coord-senior') AND NOT ('disruption.manage' = ANY(permissions));
-- 5. Simulators start healthy.
INSERT INTO sim_state(key, value) VALUES ('sis_mode','ok'), ('notifier_failing','false') ON CONFLICT (key) DO NOTHING;

-- ---- Least privilege for the runtime role (same grants as db/schema.sql) -----------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON document_version, disruption, disruption_status_change, affected_application, sim_state TO imams_app;
GRANT USAGE, SELECT ON SEQUENCE disruption_status_change_change_id_seq TO imams_app;

COMMIT;
