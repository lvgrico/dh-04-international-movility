# IMAMS — International Mobility Application Management System

**Horizon University · Digital Horizon Initiative · Software Design II** · Project **DH-04**

IMAMS manages the **outbound international mobility** lifecycle: opportunities published with partner universities, student applications, automatic eligibility validation against the Student Information System, document and academic review, nomination within a quota, the partner's host decision, the student's acceptance, and pre-departure preparation — with a complete audit trail.

> **Status:** Evaluation 4 in progress. The code at the repository root is the Evaluation 3 increment (tag `evaluation-3`), relocated without changes. It is being evolved for change request **CR-04 — Destination Suspension and Emergency Mobility Replanning**. Nothing is claimed as executed without evidence.

## Team

| Name | Role / responsibility |
|---|---|
| Laura González Rico | Product Owner / requirements analyst · Frontend lead |
| Jesús Marquez | Technical lead / architect |
| Daniel Oliveros | Security & QA (authorization, privacy, test plan) |
| Paulina Valencia | Backend developer · Proof-of-concept owner |

## Run (from the repository root)

Requirements: **Node.js ≥ 20** and **PostgreSQL 16** (or Docker).

```bash
npm install
docker compose up -d db          # or your own PostgreSQL 16 with superuser postgres / password imams
cp .env.example .env             # example values only, no real secrets
export $(grep -v '^#' .env | xargs)
createdb -h localhost -U postgres imams_test   # only for tests; with docker: docker compose exec db createdb -U postgres imams_test
npm run db:reset                 # schema, role imams_app, synthetic seed (deletes all data)
npm run db:upgrade               # instead: upgrade an Evaluation 3 database in place, keeping its data

npm start                        # API on http://localhost:3000 (ENABLE_SIMULATORS=true exposes /sim/*)
npm run worker                   # optional separate worker; it shares the simulator switches with the API
npm run demo                     # second terminal: scripted walkthrough of the Evaluation 3 flow
npm run demo:cr04                # second terminal, after a new db:reset: walkthrough of change request CR-04
npm run typecheck
npm test                         # QUOTA_TRIALS=100 ACCEPT_TRIALS=50 npm test for the evidence run
RESPONSABLE="Your Name" SIS_TRIALS=20 npm run measure:sis   # QS-03 evidence -> evidence/sis-recovery.md (resets the DB)
```

The simulator switches (`POST /sim/sis`, `POST /sim/notifier`, `GET /sim/state`) are stored in the database table `sim_state`, so the API and the standalone worker always see the same simulated SIS and notification gateway.

Synthetic users, seed data and endpoints: see [`docs/historial/evaluacion-3/README.md`](docs/historial/evaluacion-3/README.md).

**Documents (Evaluation 4, closes E3 limitation L-3).** An opportunity may declare `requiredDocumentTypes` (e.g. `["PASSPORT","TRANSCRIPT"]`); a nomination is refused with `409 NOT_NOMINATABLE` until the latest version of each required document is accepted and not expired. Seed opportunity `OPP-2027-04` requires `PASSPORT` and `TRANSCRIPT`; `OPP-2027-01…03` keep no required documents, as published in Evaluation 3. The document store is **simulated**: uploaded bytes are hashed (SHA-256) and discarded; only metadata is kept.
`POST /applications/{id}/documents` (student: `documentType`, `fileName`, `contentBase64`, optional `expiresOn`) · `POST /applications/{id}/documents/{docId}/decisions` (assigned adviser: `ACCEPT` / `REJECT` + `reason`) · `GET /applications/{id}/documents`.

**Destination disruptions (Evaluation 4, change request CR-04).** A coordinator with the permission `disruption.manage` (seed: `coord-01`, `coord-senior`) registers an institutional notice; the system identifies every affected application by scope (partner, opportunity and/or academic period), pauses it without rejecting or deleting it, blocks new nominations (and new applications, if the notice says so), keeps offers from lapsing while students wait, and tells each student the public message only — never the internal notes. Each affected application gets options according to its stage (draft / in review / ready / nominated / admitted / accepted). Registering the same notice twice is a no-op.
`POST /disruptions` · `GET /disruptions/{id}` (coordinator; includes internal notes) · `POST /disruptions/{id}/affected-applications/{appId}/options` (student: `WAIT`, `ALTERNATIVE`, `POSTPONE`, `VIRTUAL`, `WITHDRAW`, by stage) · `POST /applications/{id}/withdrawals` · `POST /nominations/{id}/declinations`. The student sees the case in `GET /applications/{id}/status` → `disruption`.

**Notices, lifting and report (CR-04-BR-06, BR-08, BR-09).** Each affected student gets their own notice; the coordinator sees, per student, whether it was delivered (and the last delivery error) and whether the student acknowledged it — `POST /disruptions/{id}/affected-applications/{appId}/acknowledgements` (student). `POST /disruptions/{id}/status-changes` (`{"status":"LIFTED","reason":"..."}`) lifts a suspension and records who and when; new actions on the opportunity are allowed again, but **no affected application resumes by itself**: each case goes to `REVIEW_REQUIRED` until a coordinator resumes it with `POST /disruptions/{id}/affected-applications/{appId}/resumptions` (`studentIntentConfirmed`, `partnerConfirmed`), which also checks expired documents, the application period and the quota, and renews a frozen offer window. `GET /disruptions` and `GET /disruptions/{id}/summary` report affected applications, pending decisions, alternatives, postponements, withdrawals, notices and unresolved cases. The worker now delivers each outbox event in its own transaction (closes E3 limitation L-6).

**Alternatives (CR-04-BR-04, BR-05).** `POST /applications/{id}/alternatives` (student: `disruptionId`, `opportunityId`, `statement`) creates a NEW draft application linked to the affected one, with priority review. It then follows the ordinary flow — submission with a fresh SIS eligibility check, triage, academic approval, the new opportunity's documents and the quota at nomination — so an alternative without a free place is refused with `409 QUOTA_EXCEEDED`. The original is kept unchanged and on hold; when the alternative's offer is accepted, the original is withdrawn as `REPLACED_BY_ALTERNATIVE` and its place and acceptance are released in the same transaction.

```json
POST /api/v1/disruptions
{ "sourceEventId": "MOB-DISRUPTION-2026-014", "scope": { "partnerId": "PARTNER-EU-018", "academicPeriod": "2027-S1" },
  "disruptionType": "NOMINATIONS_SUSPENDED", "effectiveAt": "2026-11-10T14:00:00Z", "expectedReviewDate": "2026-12-01",
  "reasonCategory": "TRAVEL_AND_OPERATIONAL_RISK", "newApplicationsAllowed": false, "newNominationsAllowed": false,
  "internalNotes": "restricted text", "studentMessage": "Your destination is temporarily suspended; your application is kept." }
```

## Repository structure

```text
.
├── README.md
├── package.json  package-lock.json  tsconfig.json  docker-compose.yml  .env.example
├── src/          domain/  application/  infrastructure/  http/  main.ts  worker.ts
├── tests/        node:test against real PostgreSQL and real HTTP
├── scripts/      demo.ts
├── db/           schema.sql (invariants live here)  seed.sql (synthetic)
├── frontend/     static clickable prototype — hard-coded data, NOT connected to the API
└── docs/
    └── historial/                     # previous evaluations, kept as delivered
        ├── evaluation-1/              # vision, requirements, backlog, risks, stakeholders (revision 1.1)
        ├── evaluation-2/              # architecture and design review, test plan, project status
        └── evaluacion-3/              # architecture update, traceability, limitations, evidence (tag evaluation-3)
```

The Evaluation 4 documentation (`docs/cambio-e-impacto/`, `docs/arquitectura-y-adrs/`, `docs/diagramas-y-trazabilidad/`) and evidence (`evidence/`) will be added as the change is built.

## Status by evaluation

| Evaluation | Content | Where | Status |
|---|---|---|---|
| 1 — Vision and requirements | Vision, requirements, backlog, risks, stakeholders, clarifications | [`docs/historial/evaluation-1/`](docs/historial/evaluation-1/) | Documented — revision 1.1 |
| 2 — Architecture and design | Quality scenarios, drivers, 11 ADRs, views, data and state model, interfaces, security, test plan | [`docs/historial/evaluation-2/`](docs/historial/evaluation-2/) | Documented |
| 3 — First increment | Apply → eligibility (simulated SIS) → triage → academic decision → nomination with quota → host decision → acceptance; 37 tests | [`docs/historial/evaluacion-3/`](docs/historial/evaluacion-3/) · tag `evaluation-3` | Implemented and verified (see its limitations) |
| 4 — Change CR-04 | Destination suspension and mobility replanning | this branch | **In progress** |

## Key design decisions (summary)

- **Modular monolith + background worker** over one PostgreSQL database; ports/adapters for the simulated identity provider, SIS and notification gateway.
- **Quota integrity** is enforced by a database transaction with a per-opportunity lock, not by the screen.
- **Separate records:** application, nomination, host decision and student acceptance — so "nominated" is never shown as "admitted".
- **One accepted mobility per student per term**, enforced by a unique constraint; accepting withdraws the student's other applications of that term.
- **Audit** is written in the same transaction as every change and is append-only for the runtime role; **SIS stays the master** of academic data.

## Conventions

- **IDs:** `US-` user stories · `SC-` success criteria · `R-` risks · `STK-` stakeholders · `CL-` clarifications · `ASM-` assumptions · `QS-` quality scenarios · `E2-ADR-` / `E3-ADR-` / `E4-ADR-` decisions · `BR-` business rules · `CR-04-BR-` change-request rules · `T-` tests.
- **Diagrams** are Mermaid blocks; GitHub renders them directly in the Markdown files.
- **Data** is synthetic. Do not commit real student data, documents or secrets.
- **Honesty rule:** every capability is labelled *implemented*, *simulated*, *designed* or *pending*; a diagram or a test plan does not establish that behaviour works.
