import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { processOutbox } from '../src/application/outbox-worker';
import { startTestApp, type TestApp } from './helpers';

/**
 * CR-04-BR-06 (mass notices, traceable delivery and acknowledgement per student), CR-04-BR-08 (lifting a suspension
 * does not resume applications automatically), CR-04-BR-09 (status changes keep effective date and responsible user),
 * the CR-04 operational report, and Evaluation 3 limitation L-6 (one failing notice must not undo the others).
 */
let t: TestApp;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

let seq = 0;
const uniq = (p: string) => `${p}-${process.pid}-${++seq}`;
const coord = () => t.login('coord-01');
const nominate = async (app: string) => t.call(await coord(), 'POST', `/api/v1/applications/${app}/nominations`, {});
const file = (s: string) => Buffer.from(s).toString('base64');

async function suspend(scope: Record<string, string>) {
  const r = await t.call(await coord(), 'POST', '/api/v1/disruptions', {
    sourceEventId: uniq('MOB-DISRUPTION'), scope, disruptionType: 'SUSPENDED', effectiveAt: new Date(Date.now() - 60_000).toISOString(),
    reasonCategory: 'TRAVEL_AND_OPERATIONAL_RISK', newApplicationsAllowed: false, newNominationsAllowed: false,
    internalNotes: 'restricted', studentMessage: 'Your destination is temporarily suspended.',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.disruptionId as string;
}
const lift = async (dis: string, who = 'coord-01', reason = 'Official notice withdrawn on 2026-12-01') =>
  t.call(await t.login(who), 'POST', `/api/v1/disruptions/${dis}/status-changes`, { status: 'LIFTED', reason });
const resume = async (dis: string, app: string, body: Record<string, unknown> = { studentIntentConfirmed: true, partnerConfirmed: true, note: 'Checked' }) =>
  t.call(await coord(), 'POST', `/api/v1/disruptions/${dis}/affected-applications/${app}/resumptions`, body);
const view = async (dis: string) => (await t.call(await coord(), 'GET', `/api/v1/disruptions/${dis}`)).body;
const kase = async (dis: string, app: string) => (await view(dis)).affected.find((a: any) => a.applicationId === app);

describe('outbox: one transaction per event (closes E3 limitation L-6)', () => {
  it('T-NOT-02 a notice that fails with an unexpected error does not undo or duplicate the others, and its error is kept', async () => {
    await processOutbox(t.deps, { force: true });                                  // drain earlier events
    const ids = [];
    for (const to of ['stu-0001', 'stu-0004', 'stu-0002']) {
      ids.push((await t.admin.query(`INSERT INTO outbox_event(event_type,payload) VALUES ('Probe',$1) RETURNING event_id`,
        [JSON.stringify({ to, template: 'probe' })])).rows[0].event_id);
    }
    const sent: string[] = [];
    const notifier = { async send(m: { to: string }) { if (m.to === 'stu-0004') throw new Error('template bug for this recipient'); sent.push(m.to); } };
    const deps = { ...t.deps, notifier };

    assert.deepEqual(await processOutbox(deps, { force: true }), { delivered: 2, failed: 1 });
    await processOutbox(deps, { force: true });                                     // a second pass retries only the failed one
    assert.deepEqual(sent, ['stu-0001', 'stu-0002'], 'each good notice was sent exactly once');
    const rows = (await t.admin.query('SELECT state, attempt_count, last_error, delivered_at FROM outbox_event WHERE event_id = ANY($1) ORDER BY event_id', [ids])).rows;
    assert.equal(rows[0].state, 'DELIVERED');
    assert.ok(rows[0].delivered_at);
    assert.equal(rows[1].state, 'RETRY_WAIT');
    assert.equal(rows[1].attempt_count, 2);
    assert.match(rows[1].last_error, /template bug/);
    assert.equal(rows[2].state, 'DELIVERED');
  });
});

describe('CR-04-BR-06: notices are traceable per student; sending is not receiving', () => {
  it('T-ACK-01 delivery and acknowledgement are recorded per student, and the first acknowledgement is kept', async () => {
    const opp = await t.publish({ places: 3 });
    const a1 = await t.readyApplication('stu-0001', opp);
    const a2 = await t.readyApplication('stu-0002', opp);
    await processOutbox(t.deps, { force: true });

    t.notifier.failing = true;                                                     // gateway down while the notices go out
    const dis = await suspend({ opportunityId: opp });
    await processOutbox(t.deps, { force: true });
    let k1 = await kase(dis, a1);
    assert.equal(k1.notice.state, 'RETRY_WAIT', 'not delivered: the coordinator can see it');
    assert.equal(k1.notice.deliveredAt, null);

    t.notifier.failing = false;
    await processOutbox(t.deps, { force: true });
    k1 = await kase(dis, a1);
    assert.equal(k1.notice.state, 'DELIVERED');
    assert.equal(k1.notice.acknowledgedAt, null, 'delivered does not mean read');

    const s1 = await t.login('stu-0001');
    const ack = await t.call(s1, 'POST', `/api/v1/disruptions/${dis}/affected-applications/${a1}/acknowledgements`);
    assert.equal(ack.status, 200);
    const again = await t.call(s1, 'POST', `/api/v1/disruptions/${dis}/affected-applications/${a1}/acknowledgements`);
    assert.equal(again.body.acknowledgedAt, ack.body.acknowledgedAt, 'acknowledging twice keeps the first time');
    assert.equal((await t.call(s1, 'POST', `/api/v1/disruptions/${dis}/affected-applications/${a2}/acknowledgements`)).status, 404,
      'a student cannot acknowledge for another student');
    assert.equal((await kase(dis, a2)).notice.acknowledgedAt, null);

    const report = (await t.call(await coord(), 'GET', `/api/v1/disruptions/${dis}/summary`)).body;
    assert.deepEqual(report.notices, { delivered: 2, notDeliveredYet: 0, failed: 0, acknowledged: 1 });
  });
});

describe('CR-04-BR-08 / BR-09: lifting a suspension', () => {
  it('T-LIFT-01 lifting is recorded with date and user, re-opens the opportunity for NEW actions, but resumes nothing by itself', async () => {
    const opp = await t.publish({ places: 3 });
    const affected = await t.readyApplication('stu-0001', opp);
    const dis = await suspend({ opportunityId: opp });

    const l = await lift(dis);
    assert.equal(l.status, 200, JSON.stringify(l.body));
    assert.equal(l.body.status, 'LIFTED');
    const change = l.body.statusChanges.at(-1);
    assert.deepEqual([change.from, change.to, change.changedBy], ['ACTIVE', 'LIFTED', 'coord-01']);
    assert.match(change.reason, /withdrawn/);
    assert.ok(change.effectiveAt);

    assert.equal((await kase(dis, affected)).handlingStatus, 'REVIEW_REQUIRED');
    assert.equal((await nominate(affected)).body.code, 'APPLICATION_ON_HOLD', 'the affected application does not resume automatically');
    const st = (await t.call(await t.login('stu-0001'), 'GET', `/api/v1/applications/${affected}/status`)).body;
    assert.match(st.nextAction, /reviewing your application/);

    const fresh = await t.readyApplication('stu-0002', opp);                     // a new application after the lift
    assert.equal((await nominate(fresh)).status, 201, 'the restriction no longer applies to new actions');
    assert.equal((await lift(dis)).body.code, 'INVALID_STATE', 'it cannot be lifted twice');
  });

  it('T-LIFT-02 resuming requires the recorded confirmations and valid documents; then the application continues', async () => {
    const opp = await t.publish({ places: 2, requiredDocumentTypes: ['PASSPORT'] });
    const app = await t.readyApplication('stu-0001', opp);
    const s1 = await t.login('stu-0001');
    const doc = await t.call(s1, 'POST', `/api/v1/applications/${app}/documents`, { documentType: 'PASSPORT', fileName: 'p.pdf', contentBase64: file('passport v1'), expiresOn: t.day(5) });
    await t.call(await t.login('adv-01'), 'POST', `/api/v1/applications/${app}/documents/${doc.body.documentId}/decisions`, { decision: 'ACCEPT' });
    const dis = await suspend({ opportunityId: opp });

    assert.equal((await resume(dis, app)).body.code, 'INVALID_STATE', 'a case cannot resume while the suspension is active');
    await lift(dis);
    assert.equal((await resume(dis, app, { studentIntentConfirmed: true })).body.code, 'VALIDATION_FAILED', 'partner confirmation is required');

    t.clock.offsetMs = 10 * 86_400_000;                                           // the passport expired while waiting
    try {
      const blocked = await resume(dis, app);
      assert.equal(blocked.body.code, 'RESUME_BLOCKED');
      assert.match(blocked.body.detail, /expired documents: PASSPORT/);
      const v2 = await t.call(s1, 'POST', `/api/v1/applications/${app}/documents`, { documentType: 'PASSPORT', fileName: 'p2.pdf', contentBase64: file('passport v2'), expiresOn: t.day(400) });
      await t.call(await t.login('adv-01'), 'POST', `/api/v1/applications/${app}/documents/${v2.body.documentId}/decisions`, { decision: 'ACCEPT' });
      const ok = await resume(dis, app);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.caseStatus, 'RESOLVED');
      assert.equal((await nominate(app)).status, 201, 'after the review the application continues its normal flow');
    } finally { t.clock.offsetMs = 0; }
    const k = await kase(dis, app);
    assert.equal(k.review.reviewedBy, 'coord-01');
    assert.equal(k.review.checks.partnerConfirmed, true);
  });

  it('T-LIFT-03 an offer frozen during the suspension gets its full acceptance window again when the case resumes', async () => {
    const opp = await t.publish({ places: 1 });
    const app = await t.readyApplication('stu-0002', opp);
    const n = await nominate(app);
    await t.call(await coord(), 'POST', `/api/v1/nominations/${n.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });
    const dis = await suspend({ opportunityId: opp });
    t.clock.offsetMs = 30 * 86_400_000;                                           // well past the original 14-day window
    try {
      await lift(dis);
      const r = await resume(dis, app);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.match(r.body.checks.dates, /offer window renewed/);
      const acc = await t.call(await t.login('stu-0002'), 'POST', `/api/v1/nominations/${n.body.nominationId}/acceptances`);
      assert.equal(acc.status, 200, `accepted after resuming, not OFFER_EXPIRED: ${JSON.stringify(acc.body)}`);
    } finally { t.clock.offsetMs = 0; }
  });

  it('T-LIFT-04 only a coordinator with disruption.manage lifts or resumes', async () => {
    const opp = await t.publish();
    const app = await t.readyApplication('stu-0001', opp);
    const dis = await suspend({ opportunityId: opp });
    assert.equal((await lift(dis, 'stu-0001')).status, 403);
    assert.equal((await lift(dis, 'adv-01')).status, 403);
    await t.admin.query(`INSERT INTO app_user(subject,display_name,role) VALUES ('coord-02','Coordinator without permission','coordinator') ON CONFLICT DO NOTHING`);
    assert.equal((await lift(dis, 'coord-02')).status, 403);
    await lift(dis);
    const st = await t.call(await t.login('stu-0001'), 'POST', `/api/v1/disruptions/${dis}/affected-applications/${app}/resumptions`, { studentIntentConfirmed: true, partnerConfirmed: true });
    assert.equal(st.status, 403, 'a student cannot resume their own case');
  });
});

describe('CR-04 operational report', () => {
  it('T-REP-01 the report counts affected, pending decisions, alternatives, postponements, withdrawals and unresolved cases', async () => {
    const opp = await t.publish({ places: 4 });
    const target = await t.publish({ places: 2 });
    const wait = await t.readyApplication('stu-0001', opp);
    const alt = await t.readyApplication('stu-0002', opp);
    const n = await nominate(await t.readyApplication('stu-0003', opp, 'acad-bus'));
    const postpone = (await t.admin.query('SELECT application_id FROM nomination WHERE nomination_id=$1', [n.body.nominationId])).rows[0].application_id;
    const leave = await t.readyApplication('stu-0001', opp);
    const dis = await suspend({ opportunityId: opp });

    await t.call(await t.login('stu-0002'), 'POST', `/api/v1/applications/${alt}/alternatives`, { disruptionId: dis, opportunityId: target, statement: 'Alternative after the suspension.' });
    await t.call(await t.login('stu-0003'), 'POST', `/api/v1/disruptions/${dis}/affected-applications/${postpone}/options`, { option: 'POSTPONE' });
    await t.call(await t.login('stu-0001'), 'POST', `/api/v1/disruptions/${dis}/affected-applications/${leave}/options`, { option: 'WITHDRAW', note: 'Changing plans' });

    const r = (await t.call(await coord(), 'GET', `/api/v1/disruptions/${dis}/summary`)).body;
    assert.equal(r.affected, 4);
    assert.deepEqual(r.byStage, { READY_FOR_NOMINATION: 3, NOMINATED: 1 });
    assert.equal(r.pendingDecisions, 1, `${wait} has not decided yet`);
    assert.deepEqual(r.alternatives, { requested: 1, inProgress: 1 });
    assert.equal(r.postponements, 1);
    assert.equal(r.withdrawals, 1);
    assert.equal(r.unresolved, 3);
    const list = (await t.call(await coord(), 'GET', '/api/v1/disruptions')).body;
    assert.equal(list.find((x: any) => x.disruptionId === dis).unresolved, 3);
    assert.equal((await t.call(await t.login('stu-0001'), 'GET', `/api/v1/disruptions/${dis}/summary`)).status, 403);
  });
});
