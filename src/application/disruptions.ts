import type { Pool, PoolClient } from 'pg';
import { E } from '../domain/errors';
import {
  allowedOptions, DISRUPTION_TYPES, handlingAfter, PAUSED_HANDLING, stageOf, STUDENT_OPTIONS,
  type DisruptionStage, type StudentOption,
} from '../domain/disruptions';
import { assertApplicationTransition } from '../domain/states';
import type { Ctx, NominationStatus, WorkflowState } from '../domain/types';
import { appendAudit, appendOutbox, withTx } from '../infrastructure/db/unit-of-work';
import { documentGapsFor } from './documents';
import { requireRole } from './authz';
import type { Deps } from './deps';

/**
 * CR-04 — Destination Suspension and Emergency Mobility Replanning (E4-ADR-001, E4-ADR-002).
 *
 * LOCK ORDER (extends E3-ADR-003, see docs):
 *   register disruption : opportunity rows (by id)  -> application rows (by id)
 *   nominate            : opportunity row           -> application row
 *   submit              : opportunity row (SHARE)   -> application row
 *   accept offer        : acceptance row (insert)   -> the student's application rows of the term (by id) -> nomination
 *   withdraw / decline  : application row           -> nomination -> acceptance
 * Nobody takes an opportunity row after an application row, and application rows are always taken in id order,
 * so these commands cannot wait on each other in a cycle.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const now = (deps: Deps) => deps.clock().toISOString();

type Db = Pool | PoolClient;
type OppRow = { opportunity_id: string; partner_id: string | null; term: string };

/** The active disruption (if any) that forbids new nominations / new applications on this opportunity. */
export async function activeRestriction(db: Db, opp: OppRow, kind: 'nominations' | 'applications', at: string) {
  const r = await db.query(
    `SELECT disruption_id, disruption_type FROM disruption d
      WHERE d.status='ACTIVE' AND d.effective_at <= $4::timestamptz
        AND ${kind === 'nominations' ? 'NOT d.new_nominations_allowed' : 'NOT d.new_applications_allowed'}
        AND (d.scope_opportunity_id IS NULL OR d.scope_opportunity_id=$1)
        AND (d.scope_partner_id IS NULL OR d.scope_partner_id=$2)
        AND (d.scope_academic_period IS NULL OR d.scope_academic_period=$3)
      ORDER BY d.registered_at LIMIT 1`, [opp.opportunity_id, opp.partner_id, opp.term, at]);
  return r.rows[0] as { disruption_id: string; disruption_type: string } | undefined;
}

/** The pending disruption case (if any) that keeps this application paused. Call it after locking the application row. */
export async function activeHold(db: Db, applicationId: string) {
  const r = await db.query(
    `SELECT a.disruption_id, d.disruption_type, a.handling_status FROM affected_application a
       JOIN disruption d ON d.disruption_id=a.disruption_id
      WHERE a.application_id=$1 AND a.handling_status = ANY($2) ORDER BY a.affected_at LIMIT 1`,
    [applicationId, PAUSED_HANDLING]);
  return r.rows[0] as { disruption_id: string; disruption_type: string; handling_status: string } | undefined;
}

export async function assertNotOnHold(db: Db, applicationId: string): Promise<void> {
  const hold = await activeHold(db, applicationId);
  if (hold) throw E.applicationOnHold(`Affected by ${hold.disruption_id} (${hold.disruption_type}); case status ${hold.handling_status}`);
}

export interface RegisterInput {
  sourceEventId?: string;
  scope?: { partnerId?: string; opportunityId?: string; academicPeriod?: string };
  disruptionType?: string;
  effectiveAt?: string;
  expectedReviewDate?: string | null;
  reasonCategory?: string;
  newApplicationsAllowed?: boolean;
  newNominationsAllowed?: boolean;
  internalNotes?: string | null;
  studentMessage?: string;
}

/** CR-04 alcance: register the institutional notice, identify every affected application, notify the students. */
export async function registerDisruption(deps: Deps, ctx: Ctx, input: RegisterInput) {
  requireRole(ctx.actor, 'coordinator');
  if (!ctx.actor.permissions.includes('disruption.manage')) throw E.forbidden('Requires permission disruption.manage');

  const scope = input.scope ?? {};
  const bad = [
    !input.sourceEventId?.trim() && 'sourceEventId',
    !(DISRUPTION_TYPES as readonly string[]).includes(input.disruptionType ?? '') && 'disruptionType',
    !(scope.partnerId || scope.opportunityId || scope.academicPeriod) && 'scope (partnerId, opportunityId or academicPeriod)',
    !(input.effectiveAt && !Number.isNaN(Date.parse(input.effectiveAt))) && 'effectiveAt',
    !(input.expectedReviewDate == null || DATE.test(input.expectedReviewDate)) && 'expectedReviewDate',
    !input.reasonCategory?.trim() && 'reasonCategory',
    typeof input.newApplicationsAllowed !== 'boolean' && 'newApplicationsAllowed',
    typeof input.newNominationsAllowed !== 'boolean' && 'newNominationsAllowed',
    !input.studentMessage?.trim() && 'studentMessage',
  ].filter(Boolean);
  if (bad.length) throw E.validation(`Invalid fields: ${bad.join(', ')}`);

  const result = await withTx(deps.pool, async (c) => {
    const existing = (await c.query('SELECT disruption_id FROM disruption WHERE source_event_id=$1', [input.sourceEventId])).rows[0];
    if (existing) return { duplicate: true as const, disruptionId: existing.disruption_id as string };

    if (scope.opportunityId) {
      const o = await c.query('SELECT 1 FROM opportunity WHERE opportunity_id=$1', [scope.opportunityId]);
      if (!o.rowCount) throw E.validation(`Unknown opportunity ${scope.opportunityId}`);
    }
    // 1. lock every opportunity in scope (id order): pending nominations and submissions on them wait for this commit
    const opps = (await c.query(
      `SELECT opportunity_id FROM opportunity
        WHERE ($1::text IS NULL OR opportunity_id=$1) AND ($2::text IS NULL OR partner_id=$2) AND ($3::text IS NULL OR term=$3)
        ORDER BY opportunity_id FOR UPDATE`,
      [scope.opportunityId ?? null, scope.partnerId ?? null, scope.academicPeriod ?? null])).rows.map((r) => r.opportunity_id as string);

    const disruptionId = `DIS-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await c.query(
      `INSERT INTO disruption(disruption_id,source_event_id,disruption_type,scope_partner_id,scope_opportunity_id,scope_academic_period,
         reason_category,internal_notes,student_message,new_applications_allowed,new_nominations_allowed,effective_at,expected_review_date,
         registered_by,registered_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [disruptionId, input.sourceEventId!.trim(), input.disruptionType, scope.partnerId ?? null, scope.opportunityId ?? null,
       scope.academicPeriod ?? null, input.reasonCategory!.trim(), input.internalNotes ?? null, input.studentMessage!.trim(),
       input.newApplicationsAllowed, input.newNominationsAllowed, input.effectiveAt, input.expectedReviewDate ?? null,
       ctx.actor.subject, now(deps)]);
    await c.query(
      `INSERT INTO disruption_status_change(disruption_id,from_status,to_status,effective_at,changed_by,reason,changed_at)
       VALUES ($1,NULL,'ACTIVE',$2,$3,$4,$5)`, [disruptionId, input.effectiveAt, ctx.actor.subject, input.reasonCategory, now(deps)]);

    // 2. lock the applications of those opportunities (id order) and record how each one is affected
    const apps = (await c.query(
      `SELECT application_id, student_subject, workflow_state FROM application
        WHERE opportunity_id = ANY($1) ORDER BY application_id FOR UPDATE`, [opps])).rows;
    // Read the nominations in a NEW statement, after the row locks were granted: a statement that waited for a
    // lock still reads the other tables as they were when it started, so a same-statement join could miss an
    // acceptance that committed while we waited (found by T-DIS-13).
    const nominationOf = new Map((await c.query(
      `SELECT DISTINCT ON (application_id) application_id, status FROM nomination
        WHERE application_id = ANY($1) ORDER BY application_id, created_at DESC`,
      [apps.map((a) => a.application_id)])).rows.map((r) => [r.application_id as string, r.status as string]));
    const byStage: Partial<Record<DisruptionStage, number>> = {};
    for (const a of apps) {
      const nominationStatus = nominationOf.get(a.application_id) ?? null;
      const stage = stageOf(a.workflow_state as WorkflowState, nominationStatus as NominationStatus | null);
      if (!stage) continue;                                   // closed applications are not affected
      // Student-facing notice: the public message only, never internal notes or risk assessments (CR-04-BR-07).
      // One outbox event per student, so delivery is traceable per student (CR-04-BR-06).
      const noticeId = await appendOutbox(c, 'DisruptionNotice', { to: a.student_subject, template: 'disruption-notice', disruptionId,
        applicationId: a.application_id, message: input.studentMessage!.trim(), options: allowedOptions(stage) });
      await c.query(
        `INSERT INTO affected_application(disruption_id,application_id,stage_at_impact,affected_at,notice_event_id) VALUES ($1,$2,$3,$4,$5)`,
        [disruptionId, a.application_id, stage, now(deps), noticeId]);
      await appendAudit(c, { applicationId: a.application_id, targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject,
        action: 'disruption.application_affected', beforeAfter: { stage, workflowState: a.workflow_state, nomination: nominationStatus },
        correlationId: ctx.correlationId });
      byStage[stage] = (byStage[stage] ?? 0) + 1;
    }
    await appendAudit(c, { targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject, action: 'disruption.registered',
      beforeAfter: { sourceEventId: input.sourceEventId, type: input.disruptionType, scope, opportunities: opps, affected: byStage },
      correlationId: ctx.correlationId });
    return { duplicate: false as const, disruptionId };
  });
  return { ...(await disruptionSummary(deps.pool, result.disruptionId)), duplicate: result.duplicate };
}

async function disruptionSummary(db: Db, disruptionId: string) {
  const d = (await db.query('SELECT *, expected_review_date::text AS expected_review FROM disruption WHERE disruption_id=$1', [disruptionId])).rows[0];
  if (!d) throw E.notFound();
  const affected = (await db.query(
    `SELECT a.application_id AS "applicationId", ap.student_subject AS "studentSubject", ap.opportunity_id AS "opportunityId",
            a.stage_at_impact AS "stageAtImpact", a.handling_status AS "handlingStatus", a.student_option AS "studentOption",
            a.option_note AS "optionNote", a.option_recorded_at AS "optionRecordedAt", a.resolved_at AS "resolvedAt",
            json_build_object('state', ev.state, 'attempts', ev.attempt_count, 'deliveredAt', ev.delivered_at,
              'lastError', ev.last_error, 'acknowledgedAt', a.acknowledged_at) AS "notice",
            CASE WHEN a.reviewed_at IS NULL THEN NULL ELSE json_build_object('reviewedBy', a.reviewed_by, 'reviewedAt', a.reviewed_at,
              'note', a.review_note, 'checks', a.review_checks) END AS "review",
            CASE WHEN alt.application_id IS NULL THEN NULL ELSE json_build_object(
              'applicationId', alt.application_id, 'opportunityId', alt.opportunity_id,
              'workflowState', alt.workflow_state, 'priorityReview', alt.priority_review) END AS "alternative"
       FROM affected_application a JOIN application ap ON ap.application_id=a.application_id
       LEFT JOIN outbox_event ev ON ev.event_id=a.notice_event_id
       LEFT JOIN LATERAL (SELECT * FROM application x WHERE x.alternative_of_application_id=a.application_id
                           AND x.origin_disruption_id=a.disruption_id ORDER BY x.created_at DESC LIMIT 1) alt ON true
      WHERE a.disruption_id=$1 ORDER BY a.application_id`, [disruptionId])).rows;
  const changes = (await db.query(
    `SELECT from_status AS "from", to_status AS "to", effective_at AS "effectiveAt", changed_by AS "changedBy", reason, changed_at AS "changedAt"
       FROM disruption_status_change WHERE disruption_id=$1 ORDER BY change_id`, [disruptionId])).rows;
  return {
    disruptionId, sourceEventId: d.source_event_id, disruptionType: d.disruption_type, status: d.status,
    scope: { partnerId: d.scope_partner_id, opportunityId: d.scope_opportunity_id, academicPeriod: d.scope_academic_period },
    newApplicationsAllowed: d.new_applications_allowed, newNominationsAllowed: d.new_nominations_allowed,
    effectiveAt: d.effective_at, expectedReviewDate: d.expected_review, reasonCategory: d.reason_category,
    internalNotes: d.internal_notes, studentMessage: d.student_message, registeredBy: d.registered_by,
    statusChanges: changes, affected,
  };
}

/** Coordinator view, including restricted internal notes. Students and advisers cannot read it. */
export async function getDisruption(deps: Deps, ctx: Ctx, disruptionId: string) {
  requireRole(ctx.actor, 'coordinator');
  return disruptionSummary(deps.pool, disruptionId);
}

/** What the student may see about the case that pauses this application (no internal notes). */
export async function studentDisruptionView(db: Db, applicationId: string, workflowState: WorkflowState, nomination: NominationStatus | null) {
  const r = (await db.query(
    `SELECT a.disruption_id, a.stage_at_impact, a.handling_status, a.student_option, a.acknowledged_at, d.status AS disruption_status,
            d.disruption_type, d.student_message, d.expected_review_date::text AS review
       FROM affected_application a JOIN disruption d ON d.disruption_id=a.disruption_id
      WHERE a.application_id=$1 AND a.handling_status = ANY($2) ORDER BY a.affected_at LIMIT 1`,
    [applicationId, PAUSED_HANDLING])).rows[0];
  if (!r) return null;
  const stage = stageOf(workflowState, nomination) ?? (r.stage_at_impact as DisruptionStage);
  return {
    disruptionId: r.disruption_id, disruptionType: r.disruption_type, message: r.student_message, expectedReviewDate: r.review,
    caseStatus: r.handling_status, stage, chosenOption: r.student_option,
    allowedOptions: r.handling_status === 'REVIEW_REQUIRED' ? [] : allowedOptions(stage),
    disruptionStatus: r.disruption_status, acknowledgedAt: r.acknowledged_at,
  };
}

/** Close every open disruption case of an application (withdrawal, declined offer). */
async function resolveCases(c: PoolClient, deps: Deps, applicationId: string, option: StudentOption | null, actor: string) {
  await c.query(
    `UPDATE affected_application SET handling_status='RESOLVED', resolved_at=$2,
            student_option=COALESCE($3, student_option), option_recorded_by=COALESCE($4, option_recorded_by),
            option_recorded_at=CASE WHEN $3::text IS NULL THEN option_recorded_at ELSE $2::timestamptz END
      WHERE application_id=$1 AND handling_status <> 'RESOLVED'`,
    [applicationId, now(deps), option, option ? actor : null]);
}

export type WithdrawalCode = 'STUDENT_WITHDREW' | 'REPLACED_BY_ALTERNATIVE';

/** Withdrawal inside an existing transaction; the caller already holds the application row lock. */
export async function withdrawLocked(
  c: PoolClient, deps: Deps, ctx: Ctx, app: any, reason: string, option: StudentOption | null, code: WithdrawalCode = 'STUDENT_WITHDREW',
) {
  assertApplicationTransition(app.workflow_state, 'WITHDRAWN');
  await c.query(`UPDATE application SET workflow_state='WITHDRAWN', withdrawn_reason=$2, row_version=row_version+1 WHERE application_id=$1`,
    [app.application_id, code]);
  await appendAudit(c, { applicationId: app.application_id, targetType: 'application', targetId: app.application_id, actor: ctx.actor.subject,
    action: 'application.withdrawn', beforeAfter: { from: app.workflow_state, to: 'WITHDRAWN' }, reason, correlationId: ctx.correlationId });
  const revoked = (await c.query(
    `UPDATE nomination SET status='REVOKED' WHERE application_id=$1 AND status IN ('AWAITING_HOST_DECISION','ADMITTED','ACCEPTED')
     RETURNING nomination_id`, [app.application_id])).rows;
  for (const r of revoked) {
    await appendAudit(c, { applicationId: app.application_id, targetType: 'nomination', targetId: r.nomination_id, actor: ctx.actor.subject,
      action: 'nomination.revoked', beforeAfter: { to: 'REVOKED' }, reason: code, correlationId: ctx.correlationId });
    const released = await c.query(`UPDATE mobility_acceptance SET status='RELEASED' WHERE nomination_id=$1 AND status='ACTIVE'`, [r.nomination_id]);
    if (released.rowCount) {
      await appendAudit(c, { applicationId: app.application_id, targetType: 'nomination', targetId: r.nomination_id, actor: ctx.actor.subject,
        action: 'acceptance.released', reason: code, correlationId: ctx.correlationId });
    }
  }
  await resolveCases(c, deps, app.application_id, option, ctx.actor.subject);
  await appendOutbox(c, 'ApplicationWithdrawn', { to: app.student_subject, template: 'application-withdrawn', applicationId: app.application_id });
}

/** Student withdraws an application (any stage before a final outcome); its place and acceptance are released. */
export async function withdrawApplication(deps: Deps, ctx: Ctx, applicationId: string, input: { reason?: string }) {
  requireRole(ctx.actor, 'student');
  if (!input.reason?.trim()) throw E.validation('reason is mandatory to withdraw');
  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app || app.student_subject !== ctx.actor.subject) throw E.notFound();
    await withdrawLocked(c, deps, ctx, app, input.reason!.trim(), null);
    return { applicationId, workflowState: 'WITHDRAWN' };
  });
}

/** Student declines an admission offer; the place is released (CL-014). */
export async function declineOffer(deps: Deps, ctx: Ctx, nominationId: string) {
  requireRole(ctx.actor, 'student');
  return withTx(deps.pool, async (c) => {
    const head = (await c.query('SELECT application_id FROM nomination WHERE nomination_id=$1', [nominationId])).rows[0];
    if (!head) throw E.notFound();
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [head.application_id])).rows[0];
    if (app.student_subject !== ctx.actor.subject) throw E.notFound();
    const nom = (await c.query('SELECT status FROM nomination WHERE nomination_id=$1 FOR UPDATE', [nominationId])).rows[0];
    if (nom.status !== 'ADMITTED') throw E.invalidState(`Only an ADMITTED offer can be declined (current: ${nom.status})`);
    await c.query(`UPDATE nomination SET status='DECLINED' WHERE nomination_id=$1`, [nominationId]);
    await appendAudit(c, { applicationId: app.application_id, targetType: 'nomination', targetId: nominationId, actor: ctx.actor.subject,
      action: 'offer.declined', beforeAfter: { from: 'ADMITTED', to: 'DECLINED' }, correlationId: ctx.correlationId });
    await resolveCases(c, deps, app.application_id, null, ctx.actor.subject);
    await appendOutbox(c, 'OfferDeclined', { to: app.student_subject, template: 'offer-declined', nominationId });
    return { nominationId, status: 'DECLINED' };
  });
}

/** The student records an option for an affected application (CR-04 "Opciones del estudiante"); nothing resumes by itself. */
export async function recordStudentOption(deps: Deps, ctx: Ctx, disruptionId: string, applicationId: string, input: { option?: string; note?: string }) {
  requireRole(ctx.actor, 'student');
  const option = input.option as StudentOption;
  if (!(STUDENT_OPTIONS as readonly string[]).includes(option)) throw E.validation(`option must be one of ${STUDENT_OPTIONS.join(', ')}`);
  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app || app.student_subject !== ctx.actor.subject) throw E.notFound();
    const kase = (await c.query('SELECT * FROM affected_application WHERE disruption_id=$1 AND application_id=$2 FOR UPDATE',
      [disruptionId, applicationId])).rows[0];
    if (!kase) throw E.notFound();
    if (kase.handling_status === 'RESOLVED') throw E.invalidState('This disruption case is already resolved');
    const nom = (await c.query('SELECT status FROM nomination WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1', [applicationId])).rows[0];
    const stage = stageOf(app.workflow_state, nom?.status ?? null);
    if (!stage) throw E.invalidState(`The application is ${app.workflow_state}`);
    if (!allowedOptions(stage).includes(option)) {
      throw E.optionNotAllowed(`${option} is not available at stage ${stage}; allowed: ${allowedOptions(stage).join(', ')}`);
    }

    if (option === 'WITHDRAW') {
      await withdrawLocked(c, deps, ctx, app, input.note?.trim() || `Withdrawn because of ${disruptionId}`, 'WITHDRAW');
    } else {
      await c.query(
        `UPDATE affected_application SET student_option=$3, option_note=$4, option_recorded_by=$5, option_recorded_at=$6, handling_status=$7
          WHERE disruption_id=$1 AND application_id=$2`,
        [disruptionId, applicationId, option, input.note?.trim() || null, ctx.actor.subject, now(deps), handlingAfter(option)]);
    }
    await appendAudit(c, { applicationId, targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject,
      action: 'disruption.option_recorded', beforeAfter: { stage, option, caseStatus: handlingAfter(option) }, reason: input.note?.trim() || null,
      correlationId: ctx.correlationId });
    return { disruptionId, applicationId, stage, option, caseStatus: handlingAfter(option) };
  });
}

/**
 * CR-04-BR-04 / BR-05: the student asks for another opportunity. The alternative is a NEW application, linked to
 * the original and to the disruption, created as a DRAFT with priority review. It then goes through the ordinary
 * flow - submission (SIS eligibility against the NEW requirements), triage, academic approval, documents and the
 * quota at nomination - so nothing is confirmed automatically and no place is reserved. The original is kept,
 * unchanged and on hold, until the alternative's offer is accepted (see acceptOffer).
 */
export async function createAlternative(
  deps: Deps, ctx: Ctx, originalId: string, input: { disruptionId?: string; opportunityId?: string; statement?: string },
) {
  requireRole(ctx.actor, 'student');
  if (!input.disruptionId) throw E.validation('disruptionId is required');
  if (!input.opportunityId) throw E.validation('opportunityId is required');
  const alternativeId = `APP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  await withTx(deps.pool, async (c) => {
    const original = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [originalId])).rows[0];
    if (!original || original.student_subject !== ctx.actor.subject) throw E.notFound();
    const kase = (await c.query('SELECT * FROM affected_application WHERE disruption_id=$1 AND application_id=$2 FOR UPDATE',
      [input.disruptionId, originalId])).rows[0];
    if (!kase) throw E.notFound();
    if (kase.handling_status === 'RESOLVED') throw E.invalidState('This disruption case is already resolved');
    const nom = (await c.query('SELECT status FROM nomination WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1', [originalId])).rows[0];
    const stage = stageOf(original.workflow_state, nom?.status ?? null);
    if (!stage || !allowedOptions(stage).includes('ALTERNATIVE')) throw E.optionNotAllowed(`ALTERNATIVE is not available (application ${original.workflow_state})`);

    if (input.opportunityId === original.opportunity_id) throw E.validation('The alternative must be a different opportunity');
    const target = (await c.query('SELECT * FROM opportunity WHERE opportunity_id=$1', [input.opportunityId])).rows[0];
    if (!target) throw E.validation(`Unknown opportunity ${input.opportunityId}`);
    const at = deps.clock().toISOString();
    const blockedApps = await activeRestriction(c, target, 'applications', at);
    if (blockedApps) throw E.applicationsSuspended(`The alternative is also affected: ${blockedApps.disruption_id} (${blockedApps.disruption_type})`);
    const blockedNoms = await activeRestriction(c, target, 'nominations', at);
    if (blockedNoms) throw E.opportunitySuspended(`The alternative is also affected: ${blockedNoms.disruption_id} (${blockedNoms.disruption_type})`);

    const open = (await c.query(
      `SELECT application_id FROM application WHERE alternative_of_application_id=$1 AND workflow_state NOT IN ('WITHDRAWN','REJECTED')`,
      [originalId])).rows[0];
    if (open) throw E.invalidState(`Alternative ${open.application_id} is already in progress for this application`);

    await c.query(
      `INSERT INTO application(application_id,opportunity_id,student_subject,statement,workflow_state,alternative_of_application_id,origin_disruption_id,priority_review)
       VALUES ($1,$2,$3,$4,'DRAFT',$5,$6,true)`,
      [alternativeId, input.opportunityId, ctx.actor.subject, input.statement ?? '', originalId, input.disruptionId]);
    await appendAudit(c, { applicationId: alternativeId, targetType: 'application', targetId: alternativeId, actor: ctx.actor.subject,
      action: 'application.alternative_created', beforeAfter: { to: 'DRAFT', alternativeOf: originalId, disruptionId: input.disruptionId, priorityReview: true },
      correlationId: ctx.correlationId });
    await c.query(
      `UPDATE affected_application SET student_option='ALTERNATIVE', option_note=$3, option_recorded_by=$4, option_recorded_at=$5, handling_status='OPTION_RECORDED'
        WHERE disruption_id=$1 AND application_id=$2`,
      [input.disruptionId, originalId, `Alternative ${alternativeId} on ${input.opportunityId}`, ctx.actor.subject, at]);
    await appendAudit(c, { applicationId: originalId, targetType: 'disruption', targetId: input.disruptionId!, actor: ctx.actor.subject,
      action: 'disruption.alternative_requested', beforeAfter: { stage, alternative: alternativeId, opportunityId: input.opportunityId },
      correlationId: ctx.correlationId });
  });
  return { applicationId: alternativeId, workflowState: 'DRAFT', alternativeOf: originalId, disruptionId: input.disruptionId, priorityReview: true,
    nextStep: 'Submit the alternative: it is validated again against the new opportunity (eligibility, review, documents and quota)' };
}

async function requireManager(ctx: Ctx) {
  requireRole(ctx.actor, 'coordinator');
  if (!ctx.actor.permissions.includes('disruption.manage')) throw E.forbidden('Requires permission disruption.manage');
}

/** CR-04-BR-06: the student confirms reading the notice. Sending a message never counts as an acknowledgement. */
export async function acknowledgeNotice(deps: Deps, ctx: Ctx, disruptionId: string, applicationId: string) {
  requireRole(ctx.actor, 'student');
  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT student_subject FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app || app.student_subject !== ctx.actor.subject) throw E.notFound();
    const kase = (await c.query('SELECT acknowledged_at FROM affected_application WHERE disruption_id=$1 AND application_id=$2 FOR UPDATE',
      [disruptionId, applicationId])).rows[0];
    if (!kase) throw E.notFound();
    if (!kase.acknowledged_at) {                                   // idempotent: the first acknowledgement is the one kept
      await c.query('UPDATE affected_application SET acknowledged_at=$3 WHERE disruption_id=$1 AND application_id=$2', [disruptionId, applicationId, now(deps)]);
      await appendAudit(c, { applicationId, targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject,
        action: 'disruption.notice_acknowledged', correlationId: ctx.correlationId });
    }
    const r = (await c.query('SELECT acknowledged_at FROM affected_application WHERE disruption_id=$1 AND application_id=$2', [disruptionId, applicationId])).rows[0];
    return { disruptionId, applicationId, acknowledgedAt: r.acknowledged_at };
  });
}

/**
 * CR-04-BR-08 / BR-09: lifting a suspension re-opens the opportunity for NEW actions, but no affected application
 * resumes by itself: every open case goes to REVIEW_REQUIRED and stays paused until a coordinator reviews it.
 */
export async function liftDisruption(deps: Deps, ctx: Ctx, disruptionId: string, input: { status?: string; reason?: string }) {
  await requireManager(ctx);
  if (input.status !== 'LIFTED') throw E.validation('status must be LIFTED');
  if (!input.reason?.trim()) throw E.validation('reason is mandatory');
  await withTx(deps.pool, async (c) => {
    const d = (await c.query('SELECT * FROM disruption WHERE disruption_id=$1 FOR UPDATE', [disruptionId])).rows[0];
    if (!d) throw E.notFound();
    if (d.status !== 'ACTIVE') throw E.invalidState(`The disruption is already ${d.status}`);
    await c.query(`UPDATE disruption SET status='LIFTED' WHERE disruption_id=$1`, [disruptionId]);
    await c.query(
      `INSERT INTO disruption_status_change(disruption_id,from_status,to_status,effective_at,changed_by,reason,changed_at)
       VALUES ($1,'ACTIVE','LIFTED',$2,$3,$4,$2)`, [disruptionId, now(deps), ctx.actor.subject, input.reason!.trim()]);
    const cases = (await c.query(
      `UPDATE affected_application SET handling_status='REVIEW_REQUIRED'
        WHERE disruption_id=$1 AND handling_status <> 'RESOLVED' RETURNING application_id`, [disruptionId])).rows;
    for (const k of cases) {
      const app = (await c.query('SELECT student_subject FROM application WHERE application_id=$1', [k.application_id])).rows[0];
      await appendOutbox(c, 'DisruptionLifted', { to: app.student_subject, template: 'disruption-lifted', disruptionId, applicationId: k.application_id,
        message: 'The suspension was lifted. The Mobility Office will review your application before it continues.' });
    }
    await appendAudit(c, { targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject, action: 'disruption.lifted',
      beforeAfter: { from: 'ACTIVE', to: 'LIFTED', casesToReview: cases.length }, reason: input.reason!.trim(), correlationId: ctx.correlationId });
  });
  return disruptionSummary(deps.pool, disruptionId);
}

/**
 * CR-04-BR-08: after the suspension is lifted, a coordinator resumes each case only after checking the student's
 * intention, the dates, the validity of documents, the partner's confirmation and the place. Intention and partner
 * confirmation are recorded by the coordinator (simulated partner); dates, documents and place are checked here.
 */
export async function resumeCase(
  deps: Deps, ctx: Ctx, disruptionId: string, applicationId: string,
  input: { studentIntentConfirmed?: boolean; partnerConfirmed?: boolean; note?: string },
) {
  await requireManager(ctx);
  if (input.studentIntentConfirmed !== true || input.partnerConfirmed !== true) {
    throw E.validation('studentIntentConfirmed and partnerConfirmed must both be true (record them before resuming)');
  }
  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app) throw E.notFound();
    const kase = (await c.query('SELECT * FROM affected_application WHERE disruption_id=$1 AND application_id=$2 FOR UPDATE',
      [disruptionId, applicationId])).rows[0];
    if (!kase) throw E.notFound();
    if (kase.handling_status === 'RESOLVED') throw E.invalidState('This case is already resolved');
    if (kase.handling_status !== 'REVIEW_REQUIRED') throw E.invalidState('Lift the disruption before resuming its cases');

    const today = now(deps).slice(0, 10);
    const problems: string[] = [];
    // documents: an accepted document that expired while waiting blocks the resumption
    const docs = await documentGapsFor(c, app, today);
    const expired = docs.gaps.filter((g) => g.reason === 'EXPIRED').map((g) => g.documentType);
    if (expired.length) problems.push(`expired documents: ${expired.join(', ')}`);
    // dates: a draft can only continue while its application period is open
    if (app.workflow_state === 'DRAFT') {
      const open = await c.query(`SELECT 1 FROM application_period WHERE opportunity_id=$1 AND opens_on <= $2 AND closes_on >= $2`, [app.opportunity_id, today]);
      if (!open.rowCount) problems.push('the application period is closed');
    }
    // place: an active nomination keeps its place; check the opportunity is not over its quota
    const nom = (await c.query(`SELECT * FROM nomination WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1`, [applicationId])).rows[0];
    const activeNomination = nom && ['AWAITING_HOST_DECISION', 'ADMITTED', 'ACCEPTED'].includes(nom.status);
    if (activeNomination) {
      const q = (await c.query(
        `SELECT v.places, (SELECT count(*)::int FROM nomination n WHERE n.opportunity_id=o.opportunity_id
                              AND n.status IN ('AWAITING_HOST_DECISION','ADMITTED','ACCEPTED')) AS used
           FROM opportunity o JOIN requirement_version v ON v.opportunity_id=o.opportunity_id AND v.version_no=o.current_version_no
          WHERE o.opportunity_id=$1`, [app.opportunity_id])).rows[0];
      if (q.used > q.places) problems.push(`the opportunity is over its quota (${q.used}/${q.places})`);
    }
    if (problems.length) throw E.resumeBlocked(problems.join('; '));

    // dates: an offer frozen while waiting gets its full acceptance window again
    let offerExpiresAt: string | null = null;
    if (nom?.status === 'ADMITTED') {
      offerExpiresAt = new Date(deps.clock().getTime() + deps.config.offerWindowDays * 86_400_000).toISOString();
      await c.query('UPDATE nomination SET offer_expires_at=$2 WHERE nomination_id=$1', [nom.nomination_id, offerExpiresAt]);
    }
    const checks = { studentIntentConfirmed: true, partnerConfirmed: true, documents: 'valid', dates: offerExpiresAt ? `offer window renewed until ${offerExpiresAt}` : 'ok',
      place: activeNomination ? 'kept by its nomination' : 'checked again at nomination' };
    await c.query(
      `UPDATE affected_application SET handling_status='RESOLVED', resolved_at=$3, reviewed_by=$4, reviewed_at=$3, review_note=$5, review_checks=$6
        WHERE disruption_id=$1 AND application_id=$2`,
      [disruptionId, applicationId, now(deps), ctx.actor.subject, input.note?.trim() || null, JSON.stringify(checks)]);
    await appendAudit(c, { applicationId, targetType: 'disruption', targetId: disruptionId, actor: ctx.actor.subject,
      action: 'disruption.case_resumed', beforeAfter: checks, reason: input.note?.trim() || null, correlationId: ctx.correlationId });
    await appendOutbox(c, 'ApplicationResumed', { to: app.student_subject, template: 'application-resumed', applicationId, offerExpiresAt });
    return { disruptionId, applicationId, caseStatus: 'RESOLVED', checks };
  });
}

/** CR-04 "Seguimiento operativo": affected, pending decisions, alternatives, postponements, withdrawals, unresolved. */
export async function disruptionReport(deps: Deps, ctx: Ctx, disruptionId: string) {
  requireRole(ctx.actor, 'coordinator');
  const d = (await deps.pool.query('SELECT disruption_id, status, disruption_type FROM disruption WHERE disruption_id=$1', [disruptionId])).rows[0];
  if (!d) throw E.notFound();
  const rows = (await deps.pool.query(
    `SELECT a.stage_at_impact, a.handling_status, a.student_option, a.acknowledged_at, ev.state AS notice_state,
            (SELECT x.workflow_state FROM application x WHERE x.alternative_of_application_id=a.application_id AND x.origin_disruption_id=a.disruption_id
              ORDER BY x.created_at DESC LIMIT 1) AS alternative_state
       FROM affected_application a LEFT JOIN outbox_event ev ON ev.event_id=a.notice_event_id WHERE a.disruption_id=$1`, [disruptionId])).rows;
  const count = (f: (r: any) => boolean) => rows.filter(f).length;
  const tally = (key: string) => rows.reduce((m: Record<string, number>, r) => { const k = r[key] ?? 'NONE'; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  return {
    disruptionId, status: d.status, disruptionType: d.disruption_type,
    affected: rows.length,
    byStage: tally('stage_at_impact'),
    byCaseStatus: tally('handling_status'),
    pendingDecisions: count((r) => r.handling_status === 'ON_HOLD' && !r.student_option),
    options: tally('student_option'),
    alternatives: { requested: count((r) => r.alternative_state), inProgress: count((r) => r.alternative_state && !['WITHDRAWN', 'REJECTED'].includes(r.alternative_state)) },
    postponements: count((r) => r.student_option === 'POSTPONE'),
    withdrawals: count((r) => r.student_option === 'WITHDRAW'),
    notices: { delivered: count((r) => r.notice_state === 'DELIVERED'), notDeliveredYet: count((r) => r.notice_state !== 'DELIVERED'),
      failed: count((r) => r.notice_state === 'DEAD_LETTER'), acknowledged: count((r) => r.acknowledged_at) },
    unresolved: count((r) => r.handling_status !== 'RESOLVED'),
  };
}

/** All disruptions with their unresolved cases (coordinator). */
export async function listDisruptions(deps: Deps, ctx: Ctx) {
  requireRole(ctx.actor, 'coordinator');
  return (await deps.pool.query(
    `SELECT d.disruption_id AS "disruptionId", d.source_event_id AS "sourceEventId", d.disruption_type AS "disruptionType", d.status,
            d.effective_at AS "effectiveAt", count(a.*)::int AS affected,
            count(a.*) FILTER (WHERE a.handling_status <> 'RESOLVED')::int AS unresolved
       FROM disruption d LEFT JOIN affected_application a ON a.disruption_id=d.disruption_id
      GROUP BY d.disruption_id ORDER BY d.registered_at DESC`)).rows;
}
