-- IMAMS schema, increment 1 (Evaluation 3). Synthetic data only.
-- Invariants live here on purpose (E2-ADR-003/004/006/011): the UI cannot be the guard.

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'imams_app') THEN
    CREATE ROLE imams_app LOGIN PASSWORD 'imams_app';
  END IF;
END $$;

-- ---- Simulated identity directory (stands in for the institutional IdP, E2-ADR-009)
CREATE TABLE app_user (
  subject      text PRIMARY KEY,
  display_name text NOT NULL,
  role         text NOT NULL CHECK (role IN ('student','adviser','coordinator','academic_coordinator','it')),
  programme    text,                                  -- academic_coordinator scope
  permissions  text[] NOT NULL DEFAULT '{}'           -- e.g. nomination.override
);
CREATE TABLE session (
  token      text PRIMARY KEY,
  subject    text NOT NULL REFERENCES app_user(subject),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE adviser_assignment (                     -- ASM-006: adviser -> opportunities
  subject        text NOT NULL REFERENCES app_user(subject),
  opportunity_id text NOT NULL,
  PRIMARY KEY (subject, opportunity_id)
);

-- ---- Opportunities, immutable requirement versions, application periods (E2-ADR-001)
CREATE TABLE opportunity (
  opportunity_id     text PRIMARY KEY,
  destination        text NOT NULL,
  partner_id         text,                            -- CR-04: a disruption may be scoped by partner
  term               text NOT NULL,
  current_version_no int  NOT NULL DEFAULT 1,
  row_version        int  NOT NULL DEFAULT 1
);
CREATE TABLE requirement_version (
  opportunity_id       text NOT NULL REFERENCES opportunity(opportunity_id),
  version_no           int  NOT NULL,
  min_gpa              numeric(3,2) NOT NULL,
  min_credits          int  NOT NULL,
  places               int  NOT NULL CHECK (places >= 0),
  horizon_deadline     date NOT NULL,
  required_document_types text[] NOT NULL DEFAULT '{}',   -- BR-02 / ADR-008: part of the material requirements
  material_fingerprint text NOT NULL,
  PRIMARY KEY (opportunity_id, version_no)
);
CREATE TABLE application_period (
  opportunity_id text NOT NULL REFERENCES opportunity(opportunity_id),
  period_no      int  NOT NULL,
  opens_on       date NOT NULL,
  closes_on      date NOT NULL,
  reason         text NOT NULL DEFAULT 'initial',
  PRIMARY KEY (opportunity_id, period_no)
);

-- ---- Application (workflow state only; SIS stays master of academic data, E2-ADR-005)
CREATE TABLE application (
  application_id     text PRIMARY KEY,
  opportunity_id     text NOT NULL REFERENCES opportunity(opportunity_id),
  student_subject    text NOT NULL REFERENCES app_user(subject),
  statement          text NOT NULL DEFAULT '',
  workflow_state     text NOT NULL CHECK (workflow_state IN
    ('DRAFT','SUBMITTED','CORRECTION_REQUESTED','IN_ACADEMIC_REVIEW','READY_FOR_NOMINATION',
     'NOMINATED','REJECTED','WITHDRAWN','RETURNED_FOR_REAPPLICATION')),
  pinned_version_no  int,
  period_no          int,
  programme          text,                            -- routing attribute copied from SIS at validation time
  withdrawn_reason   text,
  -- CR-04-BR-04: an alternative is a NEW application linked to the original; the original is never overwritten
  alternative_of_application_id text REFERENCES application(application_id),
  origin_disruption_id text,                          -- FK added after the disruption table
  priority_review    boolean NOT NULL DEFAULT false,  -- CR-04 "Revisión prioritaria" of alternatives
  row_version        int NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (opportunity_id, pinned_version_no) REFERENCES requirement_version(opportunity_id, version_no),
  FOREIGN KEY (opportunity_id, period_no) REFERENCES application_period(opportunity_id, period_no)
);
CREATE INDEX application_student_idx ON application(student_subject);

-- Pass/fail per criterion + SIS reference only, never raw GPA/credits (CL-017)
CREATE TABLE eligibility_check (
  check_id         bigserial PRIMARY KEY,
  application_id   text NOT NULL REFERENCES application(application_id),
  outcome          text NOT NULL CHECK (outcome IN ('ELIGIBLE','INELIGIBLE','PENDING_VALIDATION')),
  criteria_results jsonb,
  sis_reference    text,
  attempt_count    int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  checked_at       timestamptz
);

-- ---- Three decisions, three records (E2-ADR-004) + acceptance (E2-ADR-011)
CREATE TABLE nomination (
  nomination_id          text PRIMARY KEY,
  application_id         text NOT NULL REFERENCES application(application_id),
  opportunity_id         text NOT NULL REFERENCES opportunity(opportunity_id),
  status                 text NOT NULL CHECK (status IN
    ('AWAITING_HOST_DECISION','ADMITTED','ACCEPTED','DECLINED','OFFER_EXPIRED','REFUSED','REVOKED')),
  offer_expires_at       timestamptz,
  override_justification text,
  override_by            text,
  created_at             timestamptz NOT NULL DEFAULT now()
);
-- one ACTIVE nomination per application
CREATE UNIQUE INDEX nomination_one_active_per_application
  ON nomination(application_id) WHERE status IN ('AWAITING_HOST_DECISION','ADMITTED','ACCEPTED');
CREATE INDEX nomination_active_per_opportunity
  ON nomination(opportunity_id) WHERE status IN ('AWAITING_HOST_DECISION','ADMITTED','ACCEPTED');

CREATE TABLE host_decision (
  nomination_id text PRIMARY KEY REFERENCES nomination(nomination_id),
  outcome       text NOT NULL CHECK (outcome IN ('ADMITTED','REFUSED')),
  recorded_by   text NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mobility_acceptance (
  acceptance_id   text PRIMARY KEY,
  nomination_id   text NOT NULL REFERENCES nomination(nomination_id),
  student_subject text NOT NULL REFERENCES app_user(subject),
  term            text NOT NULL,
  status          text NOT NULL CHECK (status IN ('ACTIVE','RELEASED')),
  accepted_at     timestamptz NOT NULL DEFAULT now()
);
-- BR-16: at most ONE accepted mobility per student per term
CREATE UNIQUE INDEX mobility_acceptance_one_per_student_term
  ON mobility_acceptance(student_subject, term) WHERE status = 'ACTIVE';

-- ---- Audit (E2-ADR-006): written in the business transaction, append-only for the app role
CREATE TABLE audit_event (
  audit_id       bigserial PRIMARY KEY,
  application_id text,
  target_type    text NOT NULL,
  target_id      text NOT NULL,
  actor_subject  text NOT NULL,
  action         text NOT NULL,
  before_after   jsonb,
  reason         text,
  correlation_id text,
  occurred_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_application_idx ON audit_event(application_id);

-- ---- Transactional outbox (E2-ADR-007)
CREATE TABLE outbox_event (
  event_id        bigserial PRIMARY KEY,
  event_type      text NOT NULL,
  payload         jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','DELIVERED','RETRY_WAIT','DEAD_LETTER')),
  attempt_count   int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz,                      -- E4: delivery result per recipient (CR-04-BR-06)
  last_error      text
);

-- ---- Document versions (E2-ADR-008, BR-02, BR-07; closes E3 limitation L-3)
-- Metadata only. The document store is SIMULATED: the uploaded bytes are hashed and discarded, never kept.
-- A new upload is always a new row (versions are never overwritten); only the review fields of a version change.
CREATE TABLE document_version (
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

-- ---- CR-04 disruptions (Evaluation 4, E4-ADR-001): a fact about opportunities, kept apart from the application state
CREATE TABLE disruption (
  disruption_id            text PRIMARY KEY,
  source_event_id          text NOT NULL UNIQUE,          -- id of the official notice; registering it twice is a no-op
  disruption_type          text NOT NULL CHECK (disruption_type IN
    ('SUSPENDED','CANCELLED','NOMINATIONS_SUSPENDED','VIRTUAL_ONLY','DEPARTURE_POSTPONED')),
  scope_partner_id         text,
  scope_opportunity_id     text REFERENCES opportunity(opportunity_id),
  scope_academic_period    text,
  reason_category          text NOT NULL,
  internal_notes           text,                          -- RESTRICTED: never in student-facing output (CR-04-BR-07)
  student_message          text NOT NULL,                 -- what students may be told
  new_applications_allowed boolean NOT NULL,
  new_nominations_allowed  boolean NOT NULL,
  effective_at             timestamptz NOT NULL,
  expected_review_date     date,
  status                   text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','LIFTED')),
  registered_by            text NOT NULL,
  registered_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (scope_partner_id IS NOT NULL OR scope_opportunity_id IS NOT NULL OR scope_academic_period IS NOT NULL)
);
-- CR-04-BR-09: every status change keeps its effective date and responsible user
CREATE TABLE disruption_status_change (
  change_id     bigserial PRIMARY KEY,
  disruption_id text NOT NULL REFERENCES disruption(disruption_id),
  from_status   text,
  to_status     text NOT NULL,
  effective_at  timestamptz NOT NULL,
  changed_by    text NOT NULL,
  reason        text,
  changed_at    timestamptz NOT NULL DEFAULT now()
);
-- How each affected application is handled (CR-04-BR-02/03). The application row itself is not rewritten.
CREATE TABLE affected_application (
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
  notice_event_id    bigint REFERENCES outbox_event(event_id),   -- CR-04-BR-06: the student's own notice
  acknowledged_at    timestamptz,                                 -- the student confirmed reading it
  reviewed_by        text,                                        -- CR-04-BR-08: review before resuming
  reviewed_at        timestamptz,
  review_note        text,
  review_checks      jsonb,
  PRIMARY KEY (disruption_id, application_id)
);
ALTER TABLE application ADD CONSTRAINT application_origin_disruption_id_fkey
  FOREIGN KEY (origin_disruption_id) REFERENCES disruption(disruption_id);
CREATE INDEX application_alternative_of_idx ON application(alternative_of_application_id) WHERE alternative_of_application_id IS NOT NULL;
CREATE INDEX affected_application_app_idx ON affected_application(application_id) WHERE handling_status <> 'RESOLVED';

-- ---- Simulator switches (SIMULATION ONLY; Evaluation 4, closes E3 limitation L-8)
-- Shared by the API process and the standalone worker, so `POST /sim/sis` and `POST /sim/notifier`
-- reach both. Holds no business data; a real SIS or notification gateway would not use it.
CREATE TABLE sim_state (
  key        text PRIMARY KEY CHECK (key IN ('sis_mode','notifier_failing')),
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Least privilege for the runtime role
GRANT USAGE ON SCHEMA public TO imams_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO imams_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO imams_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_event FROM imams_app;
REVOKE UPDATE, DELETE, TRUNCATE ON requirement_version FROM imams_app;   -- versions are immutable (BR-07/ADR-001)
