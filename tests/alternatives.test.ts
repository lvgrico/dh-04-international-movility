import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, trials, type TestApp } from './helpers';

/**
 * CR-04-BR-04 (an alternative never overwrites the original; both stay related) and CR-04-BR-05 (the alternative
 * still respects eligibility, quota, deadlines and academic approval). Guide §5.7: "Un estudiante solicita una
 * alternativa sin cupo -> la reubicación no omite el control de cupo; se conserva la solicitud original".
 */
let t: TestApp;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

let seq = 0;
const uniq = (p: string) => `${p}-${process.pid}-${++seq}`;
const coord = () => t.login('coord-01');
const nominate = async (app: string) => t.call(await coord(), 'POST', `/api/v1/applications/${app}/nominations`, {});
const state = async (app: string) => (await t.admin.query('SELECT * FROM application WHERE application_id=$1', [app])).rows[0];
const status = async (student: string, app: string) => (await t.call(await t.login(student), 'GET', `/api/v1/applications/${app}/status`)).body;
const lastNomination = async (app: string) =>
  (await t.admin.query('SELECT nomination_id, status FROM nomination WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1', [app])).rows[0];

async function suspend(opportunityId: string) {
  const r = await t.call(await coord(), 'POST', '/api/v1/disruptions', {
    sourceEventId: uniq('MOB-DISRUPTION'), scope: { opportunityId }, disruptionType: 'SUSPENDED',
    effectiveAt: new Date(Date.now() - 60_000).toISOString(), reasonCategory: 'TRAVEL_AND_OPERATIONAL_RISK',
    newApplicationsAllowed: false, newNominationsAllowed: false, internalNotes: 'restricted',
    studentMessage: 'Your destination is suspended; you may ask for an alternative.',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.disruptionId as string;
}

async function askAlternative(student: string, original: string, disruptionId: string, opportunityId: string) {
  return t.call(await t.login(student), 'POST', `/api/v1/applications/${original}/alternatives`,
    { disruptionId, opportunityId, statement: 'Alternative destination after the suspension of my first choice.' });
}

/** Submit -> triage -> academic approval of an existing application (the same steps as any application). */
async function advance(student: string, app: string, acad = 'acad-eng') {
  const sub = await t.call(await t.login(student), 'POST', `/api/v1/applications/${app}/submissions`);
  if (sub.body.eligibility?.outcome !== 'ELIGIBLE') return sub;
  await t.call(await t.login('adv-01'), 'POST', `/api/v1/applications/${app}/triage`, { decision: 'ACCEPT' });
  return t.call(await t.login(acad), 'POST', `/api/v1/applications/${app}/academic-decisions`, { decision: 'APPROVED' });
}

async function accepted(student: string, opp: string) {
  const app = await t.readyApplication(student, opp);
  const n = await nominate(app);
  await t.call(await coord(), 'POST', `/api/v1/nominations/${n.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });
  const a = await t.call(await t.login(student), 'POST', `/api/v1/nominations/${n.body.nominationId}/acceptances`);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return { app, nominationId: n.body.nominationId as string };
}

describe('CR-04 alternatives (BR-04, BR-05)', () => {
  it('T-ALT-01 BR-04: the alternative is a new application linked to the original; the original keeps its state and history', async () => {
    const opp = await t.publish({ partnerId: uniq('PARTNER-A') });
    const target = await t.publish({ partnerId: uniq('PARTNER-B') });
    const original = await t.readyApplication('stu-0001', opp);
    const auditBefore = (await t.admin.query('SELECT count(*)::int AS n FROM audit_event WHERE application_id=$1', [original])).rows[0].n;
    const dis = await suspend(opp);

    const alt = await askAlternative('stu-0001', original, dis, target);
    assert.equal(alt.status, 201, JSON.stringify(alt.body));
    assert.equal(alt.body.workflowState, 'DRAFT', 'nothing is confirmed: the alternative starts as a draft');
    assert.equal(alt.body.priorityReview, true);

    const o = await state(original);
    assert.equal(o.workflow_state, 'READY_FOR_NOMINATION', 'the original is not overwritten');
    assert.equal(o.opportunity_id, opp);
    const a = await state(alt.body.applicationId);
    assert.equal(a.alternative_of_application_id, original);
    assert.equal(a.origin_disruption_id, dis);

    const so = await status('stu-0001', original);
    assert.deepEqual(so.alternatives.map((x: any) => x.applicationId), [alt.body.applicationId]);
    assert.equal(so.disruption.chosenOption, 'ALTERNATIVE');
    assert.equal(so.disruption.caseStatus, 'OPTION_RECORDED', 'the original stays on hold');
    const sa = await status('stu-0001', alt.body.applicationId);
    assert.deepEqual(sa.alternativeOf, { applicationId: original, disruptionId: dis });
    const auditAfter = (await t.admin.query('SELECT count(*)::int AS n FROM audit_event WHERE application_id=$1', [original])).rows[0].n;
    assert.ok(auditAfter > auditBefore, 'earlier history is kept and the request is added to it');

    const view = (await t.call(await coord(), 'GET', `/api/v1/disruptions/${dis}`)).body;
    const kase = view.affected.find((x: any) => x.applicationId === original);
    assert.equal(kase.alternative.applicationId, alt.body.applicationId, 'the coordinator follows the alternative from the case');
    assert.equal(kase.alternative.priorityReview, true);
  });

  it('T-ALT-02 BR-05: the alternative is validated again against the NEW opportunity: eligibility and documents are not carried over', async () => {
    const opp = await t.publish({ partnerId: uniq('PARTNER-A') });
    const strict = await t.publish({ partnerId: uniq('PARTNER-C'), minGpa: 3.9 });            // stu-0001 has 3.8
    const withDocs = await t.publish({ partnerId: uniq('PARTNER-D'), requiredDocumentTypes: ['PASSPORT'] });
    const original = await t.readyApplication('stu-0001', opp);
    const dis = await suspend(opp);

    const a1 = await askAlternative('stu-0001', original, dis, strict);
    const sub = await advance('stu-0001', a1.body.applicationId);
    assert.equal(sub.body.eligibility.outcome, 'INELIGIBLE', 'the SIS is asked again with the new requirements');

    await t.call(await t.login('stu-0001'), 'POST', `/api/v1/applications/${a1.body.applicationId}/withdrawals`, { reason: 'Not eligible there' });
    const a2 = await askAlternative('stu-0001', original, dis, withDocs);
    assert.equal(a2.status, 201, 'after the first alternative is closed, another one can be requested');
    assert.equal((await advance('stu-0001', a2.body.applicationId)).status, 200);
    const n = await nominate(a2.body.applicationId);
    assert.equal(n.body.code, 'NOT_NOMINATABLE');
    assert.match(n.body.detail, /PASSPORT \(MISSING\)/, 'the new opportunity\'s documents are required again');
  });

  it('T-ALT-03 rubric: an alternative WITHOUT a free place is not confirmed, and the original is kept', async () => {
    const opp = await t.publish({ partnerId: uniq('PARTNER-A') });
    const full = await t.publish({ partnerId: uniq('PARTNER-E'), places: 1 });
    const holder = await t.readyApplication('stu-0002', full);
    assert.equal((await nominate(holder)).status, 201, 'the only place is taken by another student');
    const original = await t.readyApplication('stu-0001', opp);
    const dis = await suspend(opp);

    const alt = await askAlternative('stu-0001', original, dis, full);
    assert.equal(alt.status, 201, 'asking is allowed: there is no reservation and no confirmation yet');
    assert.equal((await advance('stu-0001', alt.body.applicationId)).status, 200);
    const r = await nominate(alt.body.applicationId);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'QUOTA_EXCEEDED');
    assert.equal(await lastNomination(alt.body.applicationId), undefined, 'no nomination for the alternative');
    assert.equal((await t.call(await coord(), 'GET', `/api/v1/opportunities/${full}/places`)).body.activeNominations, 1);

    assert.equal((await state(original)).workflow_state, 'READY_FOR_NOMINATION', 'the original still exists');
    assert.equal((await status('stu-0001', original)).disruption.caseStatus, 'OPTION_RECORDED', 'its case stays open');
  });

  it('T-ALT-04 accepting the alternative replaces an ACCEPTED original of the same term in one transaction', async () => {
    const term = uniq('2033-T');
    const opp = await t.publish({ partnerId: uniq('PARTNER-A'), term });
    const target = await t.publish({ partnerId: uniq('PARTNER-F'), term });
    const orig = await accepted('stu-0002', opp);
    const dis = await suspend(opp);

    const alt = await askAlternative('stu-0002', orig.app, dis, target);
    await advance('stu-0002', alt.body.applicationId);
    const n = await nominate(alt.body.applicationId);
    assert.equal(n.status, 201, JSON.stringify(n.body));
    await t.call(await coord(), 'POST', `/api/v1/nominations/${n.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });
    const acc = await t.call(await t.login('stu-0002'), 'POST', `/api/v1/nominations/${n.body.nominationId}/acceptances`);
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    assert.equal(acc.body.replacedApplication, orig.app);

    const o = await state(orig.app);
    assert.equal(o.workflow_state, 'WITHDRAWN');
    assert.equal(o.withdrawn_reason, 'REPLACED_BY_ALTERNATIVE');
    assert.equal((await lastNomination(orig.app)).status, 'REVOKED');
    const acceptances = await t.admin.query(
      `SELECT nomination_id, status FROM mobility_acceptance WHERE student_subject='stu-0002' AND term=$1 ORDER BY accepted_at`, [term]);
    assert.deepEqual(acceptances.rows.map((r) => r.status), ['RELEASED', 'ACTIVE'], 'one active acceptance per term, the old one released');
    assert.equal((await t.call(await coord(), 'GET', `/api/v1/opportunities/${opp}/places`)).body.activeNominations, 0, 'the original place is free');
    const kase = (await t.call(await coord(), 'GET', `/api/v1/disruptions/${dis}`)).body.affected.find((x: any) => x.applicationId === orig.app);
    assert.equal(kase.handlingStatus, 'RESOLVED');
    assert.equal(kase.studentOption, 'ALTERNATIVE');
  });

  it('T-ALT-05 refusals: same opportunity, suspended target, another student, no open case, two alternatives at once', async () => {
    const opp = await t.publish({ partnerId: uniq('PARTNER-A') });
    const target = await t.publish({ partnerId: uniq('PARTNER-G') });
    const alsoSuspended = await t.publish({ partnerId: uniq('PARTNER-H') });
    const original = await t.readyApplication('stu-0001', opp);
    const dis = await suspend(opp);
    await suspend(alsoSuspended);

    assert.equal((await askAlternative('stu-0001', original, dis, opp)).body.code, 'VALIDATION_FAILED');
    assert.equal((await askAlternative('stu-0001', original, dis, alsoSuspended)).body.code, 'APPLICATIONS_SUSPENDED');
    assert.equal((await askAlternative('stu-0002', original, dis, target)).status, 404, 'another student cannot ask for it');
    const unaffected = await t.readyApplication('stu-0001', target);
    assert.equal((await askAlternative('stu-0001', unaffected, dis, opp)).status, 404, 'only an affected application has a case');

    assert.equal((await askAlternative('stu-0001', original, dis, target)).status, 201);
    const second = await askAlternative('stu-0001', original, dis, await t.publish({ partnerId: uniq('PARTNER-I') }));
    assert.equal(second.body.code, 'INVALID_STATE', 'one alternative in progress at a time');
  });

  it(`T-ALT-06 accepting the alternative while the student withdraws the original: ${trials('ALT_TRIALS', 10)} trials, no deadlock, one active acceptance`, async () => {
    const n = trials('ALT_TRIALS', 10);
    for (let i = 0; i < n; i++) {
      const term = uniq('2034-T');
      const opp = await t.publish({ partnerId: uniq('PARTNER-A'), term });
      const target = await t.publish({ partnerId: uniq('PARTNER-J'), term });
      const orig = await accepted('stu-0001', opp);
      const dis = await suspend(opp);
      const alt = await askAlternative('stu-0001', orig.app, dis, target);
      await advance('stu-0001', alt.body.applicationId);
      const nom = await nominate(alt.body.applicationId);
      await t.call(await coord(), 'POST', `/api/v1/nominations/${nom.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });

      const s = await t.login('stu-0001');
      const [acc, wdr] = await Promise.all([
        t.call(s, 'POST', `/api/v1/nominations/${nom.body.nominationId}/acceptances`),
        t.call(s, 'POST', `/api/v1/applications/${orig.app}/withdrawals`, { reason: 'Changing to the alternative' }),
      ]);
      assert.ok([200].includes(acc.status), `acceptance: ${JSON.stringify(acc.body)}`);
      assert.ok([200, 409].includes(wdr.status), `withdrawal: ${JSON.stringify(wdr.body)}`);
      assert.equal((await state(orig.app)).workflow_state, 'WITHDRAWN');
      const active = await t.admin.query(`SELECT count(*)::int AS n FROM mobility_acceptance WHERE student_subject='stu-0001' AND term=$1 AND status='ACTIVE'`, [term]);
      assert.equal(active.rows[0].n, 1);
    }
  });
});
