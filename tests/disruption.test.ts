import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { expireOffers } from '../src/application/offers';
import { allowedOptions, stageOf } from '../src/domain/disruptions';
import { startTestApp, trials, type TestApp } from './helpers';

/**
 * CR-04 — Destination Suspension and Emergency Mobility Replanning.
 * Scenarios follow §5.7 of the Evaluation 4 change-request guide. Each test scopes its disruption to its own
 * synthetic partner or opportunity so it cannot touch the data of another test.
 */
let t: TestApp;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

let seq = 0;
const uniq = (p: string) => `${p}-${process.pid}-${++seq}`;
const SECRET = 'INTERNAL: partner security briefing 14/11, risk level 4 - do not share';

async function register(scope: Record<string, string>, over: Record<string, unknown> = {}, who = 'coord-01') {
  return t.call(await t.login(who), 'POST', '/api/v1/disruptions', {
    sourceEventId: uniq('MOB-DISRUPTION'), scope, disruptionType: 'NOMINATIONS_SUSPENDED',
    effectiveAt: new Date(Date.now() - 60_000).toISOString(), expectedReviewDate: t.day(14),
    reasonCategory: 'TRAVEL_AND_OPERATIONAL_RISK', newApplicationsAllowed: false, newNominationsAllowed: false,
    internalNotes: SECRET, studentMessage: 'Your destination is temporarily suspended. Your application is kept and you can choose how to continue.',
    ...over,
  });
}
const coord = () => t.login('coord-01');
const nominate = async (app: string) => t.call(await coord(), 'POST', `/api/v1/applications/${app}/nominations`, {});
const status = async (student: string, app: string) => (await t.call(await t.login(student), 'GET', `/api/v1/applications/${app}/status`)).body;
const state = async (app: string) => (await t.admin.query('SELECT workflow_state FROM application WHERE application_id=$1', [app])).rows[0].workflow_state;
const lastNomination = async (app: string) =>
  (await t.admin.query('SELECT nomination_id, status FROM nomination WHERE application_id=$1 ORDER BY created_at DESC LIMIT 1', [app])).rows[0];

async function nominated(student: string, opp: string, acad = 'acad-eng') {
  const app = await t.readyApplication(student, opp, acad);
  const n = await nominate(app);
  assert.equal(n.status, 201, JSON.stringify(n.body));
  return { app, nominationId: n.body.nominationId as string };
}
async function admitted(student: string, opp: string, acad = 'acad-eng') {
  const r = await nominated(student, opp, acad);
  assert.equal((await t.call(await coord(), 'POST', `/api/v1/nominations/${r.nominationId}/host-decisions`, { outcome: 'ADMITTED' })).status, 201);
  return r;
}

describe('CR-04 rules without a database', () => {
  it('T-DIS-00 stage of an application and the options each stage offers (CR-04-BR-03)', () => {
    assert.equal(stageOf('DRAFT', null), 'DRAFT');
    assert.equal(stageOf('CORRECTION_REQUESTED', null), 'IN_REVIEW');
    assert.equal(stageOf('NOMINATED', 'AWAITING_HOST_DECISION'), 'NOMINATED');
    assert.equal(stageOf('NOMINATED', 'ACCEPTED'), 'ACCEPTED');
    assert.equal(stageOf('NOMINATED', 'REFUSED'), null, 'an ended nomination is not affected');
    assert.equal(stageOf('WITHDRAWN', null), null);
    assert.deepEqual(allowedOptions('READY_FOR_NOMINATION'), ['WAIT', 'ALTERNATIVE', 'WITHDRAW']);
    assert.ok(allowedOptions('NOMINATED').includes('POSTPONE') && !allowedOptions('NOMINATED').includes('VIRTUAL'));
    assert.ok(allowedOptions('ACCEPTED').includes('VIRTUAL'));
  });
});

describe('CR-04 — a suspension affects applications differently according to their stage', () => {
  const P = uniq('PARTNER-EU');
  const ids: Record<string, string> = {};
  let o1 = '', o2 = '', other = '', disruptionId = '', admittedNomination = '';

  before(async () => {
    o1 = await t.publish({ places: 5, partnerId: P, term: '2027-S1' });
    o2 = await t.publish({ places: 2, partnerId: P, term: '2027-S2' });
    other = await t.publish({ places: 2, partnerId: uniq('PARTNER-LATAM'), term: '2027-S1' });

    const s1 = await t.login('stu-0001'), s2 = await t.login('stu-0002'), s4 = await t.login('stu-0004');
    ids.draft = (await t.call(s1, 'POST', '/api/v1/applications', { opportunityId: o1, statement: 'Draft kept during a suspension.' })).body.applicationId;
    ids.inReview = (await t.call(s2, 'POST', '/api/v1/applications', { opportunityId: o1, statement: 'In academic review when suspended.' })).body.applicationId;
    await t.call(s2, 'POST', `/api/v1/applications/${ids.inReview}/submissions`);
    await t.call(await t.login('adv-01'), 'POST', `/api/v1/applications/${ids.inReview}/triage`, { decision: 'ACCEPT' });
    ids.ready = await t.readyApplication('stu-0003', o1, 'acad-bus');
    ids.nominated = (await nominated('stu-0001', o1)).app;
    const adm = await admitted('stu-0002', o1);
    ids.admitted = adm.app; admittedNomination = adm.nominationId;
    const acc = await admitted('stu-0002', o2);
    assert.equal((await t.call(s2, 'POST', `/api/v1/nominations/${acc.nominationId}/acceptances`)).status, 200);
    ids.accepted = acc.app;
    ids.rejected = (await t.call(s4, 'POST', '/api/v1/applications', { opportunityId: o1, statement: 'Ineligible and rejected before.' })).body.applicationId;
    await t.call(s4, 'POST', `/api/v1/applications/${ids.rejected}/submissions`);
    await t.call(await t.login('adv-01'), 'POST', `/api/v1/applications/${ids.rejected}/triage`, { decision: 'REJECT', reason: 'Not eligible' });

    const r = await register({ partnerId: P });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    disruptionId = r.body.disruptionId;
  });

  it('T-DIS-01 registering the notice identifies every affected application by scope and stage; closed ones and other partners are not included', async () => {
    const d = (await t.call(await coord(), 'GET', `/api/v1/disruptions/${disruptionId}`)).body;
    const byApp = Object.fromEntries(d.affected.map((a: any) => [a.applicationId, a.stageAtImpact]));
    assert.deepEqual(byApp, {
      [ids.draft]: 'DRAFT', [ids.inReview]: 'IN_REVIEW', [ids.ready]: 'READY_FOR_NOMINATION',
      [ids.nominated]: 'NOMINATED', [ids.admitted]: 'ADMITTED', [ids.accepted]: 'ACCEPTED',
    });
    assert.ok(!(ids.rejected in byApp), 'a rejected application is not affected');
    assert.ok(d.affected.every((a: any) => a.opportunityId === o1 || a.opportunityId === o2), 'only the partner in scope');
    assert.equal(d.statusChanges.length, 1);
    assert.equal(d.statusChanges[0].to, 'ACTIVE');
    assert.equal(d.statusChanges[0].changedBy, 'coord-01', 'CR-04-BR-09: responsible user and effective date are kept');
    assert.equal(d.expectedReviewDate, t.day(14), 'a date travels as YYYY-MM-DD, not shifted by the server time zone');
  });

  it('T-DIS-02 CR-04-BR-01: a new nomination is refused while the suspension is active, even calling the API directly, and leaves no nomination', async () => {
    const r = await nominate(ids.ready);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OPPORTUNITY_SUSPENDED');
    assert.match(r.body.detail, new RegExp(disruptionId));
    assert.equal(await lastNomination(ids.ready), undefined, 'no nomination row was created');
    const audit = await t.admin.query(`SELECT count(*)::int AS n FROM audit_event WHERE application_id=$1 AND action='nomination.created'`, [ids.ready]);
    assert.equal(audit.rows[0].n, 0);
    const sub = await t.call(await t.login('stu-0001'), 'POST', `/api/v1/applications/${ids.draft}/submissions`);
    assert.equal(sub.body.code, 'APPLICATIONS_SUSPENDED', 'this notice also closes new applications');
  });

  it('T-DIS-03 CR-04-BR-02: no affected application was rejected, withdrawn or deleted; each keeps its state and history', async () => {
    assert.equal(await state(ids.draft), 'DRAFT');
    assert.equal(await state(ids.inReview), 'IN_ACADEMIC_REVIEW');
    assert.equal(await state(ids.ready), 'READY_FOR_NOMINATION');
    assert.equal(await state(ids.nominated), 'NOMINATED');
    assert.equal((await lastNomination(ids.admitted)).status, 'ADMITTED');
    assert.equal((await lastNomination(ids.accepted)).status, 'ACCEPTED');
    const n = await t.admin.query('SELECT count(*)::int AS n FROM application WHERE application_id = ANY($1)', [Object.values(ids)]);
    assert.equal(n.rows[0].n, Object.keys(ids).length);
  });

  it('T-DIS-04 CR-04-BR-03: each stage is offered different options, and an option of another stage is refused', async () => {
    assert.deepEqual((await status('stu-0003', ids.ready)).disruption.allowedOptions, ['WAIT', 'ALTERNATIVE', 'WITHDRAW']);
    assert.deepEqual((await status('stu-0001', ids.nominated)).disruption.allowedOptions, ['WAIT', 'ALTERNATIVE', 'POSTPONE', 'WITHDRAW']);
    assert.deepEqual((await status('stu-0002', ids.accepted)).disruption.allowedOptions, ['WAIT', 'ALTERNATIVE', 'POSTPONE', 'VIRTUAL', 'WITHDRAW']);

    const s3 = await t.login('stu-0003');
    const bad = await t.call(s3, 'POST', `/api/v1/disruptions/${disruptionId}/affected-applications/${ids.ready}/options`, { option: 'POSTPONE' });
    assert.equal(bad.body.code, 'OPTION_NOT_ALLOWED');
    const virt = await t.call(await t.login('stu-0002'), 'POST', `/api/v1/disruptions/${disruptionId}/affected-applications/${ids.accepted}/options`,
      { option: 'VIRTUAL', note: 'I can follow the courses online' });
    assert.equal(virt.status, 200);
    assert.equal(virt.body.caseStatus, 'OPTION_RECORDED');
    assert.equal((await status('stu-0002', ids.accepted)).disruption.chosenOption, 'VIRTUAL', 'recording an option does not resume the application');
    const other = await t.call(await t.login('stu-0001'), 'POST', `/api/v1/disruptions/${disruptionId}/affected-applications/${ids.accepted}/options`, { option: 'WAIT' });
    assert.equal(other.status, 404, 'a student cannot answer for another student');
  });

  it('T-DIS-05 a paused application does not advance: no academic decision, no acceptance, and its offer does not expire', async () => {
    const acad = await t.call(await t.login('acad-eng'), 'POST', `/api/v1/applications/${ids.inReview}/academic-decisions`, { decision: 'APPROVED' });
    assert.equal(acad.body.code, 'APPLICATION_ON_HOLD');
    const acc = await t.call(await t.login('stu-0002'), 'POST', `/api/v1/nominations/${admittedNomination}/acceptances`);
    assert.equal(acc.body.code, 'APPLICATION_ON_HOLD');
    t.clock.offsetMs = 20 * 86_400_000;                                 // past the 14-day offer window
    try { await expireOffers(t.deps); } finally { t.clock.offsetMs = 0; }
    assert.equal((await lastNomination(ids.admitted)).status, 'ADMITTED', 'the offer is kept while the student waits');
  });

  it('T-DIS-06 withdrawing because of the disruption closes the case, revokes the nomination and releases the place', async () => {
    const before = (await t.call(await coord(), 'GET', `/api/v1/opportunities/${o1}/places`)).body.activeNominations;
    const w = await t.call(await t.login('stu-0001'), 'POST', `/api/v1/disruptions/${disruptionId}/affected-applications/${ids.nominated}/options`,
      { option: 'WITHDRAW', note: 'I will apply again next year' });
    assert.equal(w.body.caseStatus, 'RESOLVED');
    assert.equal(await state(ids.nominated), 'WITHDRAWN');
    assert.equal((await lastNomination(ids.nominated)).status, 'REVOKED');
    assert.equal((await t.call(await coord(), 'GET', `/api/v1/opportunities/${o1}/places`)).body.activeNominations, before - 1);
    assert.equal((await status('stu-0001', ids.nominated)).disruption, null, 'no open case is left');
  });

  it('T-DIS-07 CR-04-BR-07: students see the public message only; internal notes stay out of their screens and notices', async () => {
    const st = await status('stu-0003', ids.ready);
    assert.match(st.disruption.message, /temporarily suspended/);
    assert.doesNotMatch(JSON.stringify(st), /INTERNAL|risk level/);
    const notices = await t.admin.query(`SELECT payload FROM outbox_event WHERE event_type='DisruptionNotice' AND payload->>'disruptionId'=$1`, [disruptionId]);
    assert.equal(notices.rowCount, 6, 'one notice per affected application');
    assert.ok(notices.rows.every((r) => !JSON.stringify(r.payload).includes('INTERNAL')));
    assert.equal((await t.call(await t.login('stu-0003'), 'GET', `/api/v1/disruptions/${disruptionId}`)).status, 403);
    assert.equal((await t.call(await t.login('adv-01'), 'GET', `/api/v1/disruptions/${disruptionId}`)).status, 403);
    assert.equal((await t.call(await coord(), 'GET', `/api/v1/disruptions/${disruptionId}`)).body.internalNotes, SECRET);
  });

  it('T-DIS-08 an opportunity outside the notice continues its normal flow (regression)', async () => {
    const app = await t.readyApplication('stu-0003', other, 'acad-bus');
    assert.equal((await nominate(app)).status, 201);
  });
});

describe('CR-04 — registration rules', () => {
  it('T-DIS-09 the same notice registered twice creates no second disruption, cases or notices', async () => {
    const opp = await t.publish({ partnerId: uniq('PARTNER-DUP') });
    await t.readyApplication('stu-0001', opp);
    const event = uniq('MOB-DISRUPTION-DUP');
    const first = await register({ opportunityId: opp }, { sourceEventId: event });
    const second = await register({ opportunityId: opp }, { sourceEventId: event });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.disruptionId, first.body.disruptionId);
    const n = await t.admin.query(`SELECT count(*)::int AS n FROM outbox_event WHERE event_type='DisruptionNotice' AND payload->>'disruptionId'=$1`, [first.body.disruptionId]);
    assert.equal(n.rows[0].n, 1);
  });

  it('T-DIS-10 only a coordinator with disruption.manage registers a notice, and the notice needs a scope', async () => {
    assert.equal((await register({ academicPeriod: '2099-S1' }, {}, 'stu-0001')).status, 403);
    assert.equal((await register({ academicPeriod: '2099-S1' }, {}, 'adv-01')).status, 403);
    await t.admin.query(`INSERT INTO app_user(subject,display_name,role) VALUES ('coord-02','Coordinator without permission','coordinator') ON CONFLICT DO NOTHING`);
    assert.equal((await register({ academicPeriod: '2099-S1' }, {}, 'coord-02')).status, 403);
    const noScope = await register({});
    assert.equal(noScope.body.code, 'VALIDATION_FAILED');
    assert.match(noScope.body.detail, /scope/);
  });

  it('T-DIS-11 a notice that still allows nominations pauses its affected applications but not new ones on other opportunities', async () => {
    const opp = await t.publish({ places: 2, partnerId: uniq('PARTNER-POSTPONE') });
    const app = await t.readyApplication('stu-0002', opp);
    const r = await register({ opportunityId: opp }, { disruptionType: 'DEPARTURE_POSTPONED', newNominationsAllowed: true, newApplicationsAllowed: true });
    assert.equal(r.status, 201);
    assert.equal((await nominate(app)).body.code, 'APPLICATION_ON_HOLD', 'the affected application waits for its case to be resolved');
  });
});

describe('CR-04 — concurrency with the existing commands (E4-ADR-002 lock order)', () => {
  const n = trials('DIS_TRIALS', 10);

  it(`T-DIS-12 a nomination racing the suspension of its opportunity: ${n} trials, each with one consistent outcome and no deadlock`, async (ctx) => {
    const outcomes = { nominatedThenAffected: 0, refused: 0 };
    for (let i = 0; i < n; i++) {
      const opp = await t.publish({ partnerId: uniq('PARTNER-RACE') });
      const app = await t.readyApplication('stu-0001', opp);
      const [nom, reg] = await Promise.all([nominate(app), register({ opportunityId: opp })]);
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      const kase = reg.body.affected.find((a: any) => a.applicationId === app);
      if (nom.status === 201) {
        assert.equal(kase.stageAtImpact, 'NOMINATED', 'nominated first, so it is affected as nominated');
        outcomes.nominatedThenAffected++;
      } else {
        assert.equal(nom.body.code, 'OPPORTUNITY_SUSPENDED', JSON.stringify(nom.body));
        assert.equal(await lastNomination(app), undefined);
        assert.equal(kase.stageAtImpact, 'READY_FOR_NOMINATION');
        outcomes.refused++;
      }
    }
    assert.equal(outcomes.nominatedThenAffected + outcomes.refused, n);
    ctx.diagnostic(`nomination won ${outcomes.nominatedThenAffected}, suspension won ${outcomes.refused} of ${n}`);
  });

  it(`T-DIS-13 an acceptance racing the suspension of its opportunity: ${n} trials, consistent and without deadlock`, async (ctx) => {
    let accepted = 0;
    for (let i = 0; i < n; i++) {
      const opp = await t.publish({ partnerId: uniq('PARTNER-RACE-ACC'), term: uniq('2031-T') });
      const { app, nominationId } = await admitted('stu-0002', opp);
      const [acc, reg] = await Promise.all([
        t.call(await t.login('stu-0002'), 'POST', `/api/v1/nominations/${nominationId}/acceptances`),
        register({ opportunityId: opp }),
      ]);
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      const kase = reg.body.affected.find((a: any) => a.applicationId === app);
      if (acc.status === 200) { assert.equal(kase.stageAtImpact, 'ACCEPTED'); accepted++; }
      else {
        assert.equal(acc.body.code, 'APPLICATION_ON_HOLD', JSON.stringify(acc.body));
        assert.equal(kase.stageAtImpact, 'ADMITTED');
        assert.equal((await lastNomination(app)).status, 'ADMITTED');
      }
    }
    ctx.diagnostic(`acceptance won ${accepted}, suspension won ${n - accepted} of ${n}`);
  });
});

describe('withdrawal and declined offers (needed by the CR-04 options)', () => {
  it('T-WDR-01 a student withdraws with a reason; an accepted mobility is released, so another offer of that term can be accepted', async () => {
    const term = uniq('2032-T');
    const a = await admitted('stu-0001', await t.publish({ term }));
    const b = await admitted('stu-0001', await t.publish({ term }));
    const s = await t.login('stu-0001');
    assert.equal((await t.call(s, 'POST', `/api/v1/nominations/${a.nominationId}/acceptances`)).status, 200);
    assert.equal((await t.call(s, 'POST', `/api/v1/applications/${a.app}/withdrawals`, {})).body.code, 'VALIDATION_FAILED', 'reason is mandatory');
    assert.equal((await t.call(s, 'POST', `/api/v1/applications/${a.app}/withdrawals`, { reason: 'Family reasons' })).status, 200);
    const acc = await t.admin.query('SELECT status FROM mobility_acceptance WHERE nomination_id=$1', [a.nominationId]);
    assert.equal(acc.rows[0].status, 'RELEASED');
    assert.equal((await t.call(await t.login('stu-0002'), 'POST', `/api/v1/applications/${b.app}/withdrawals`, { reason: 'x' })).status, 404);
    // b was withdrawn by the acceptance cascade of a (same term); a new offer in that term is now acceptable again
    const c = await admitted('stu-0001', await t.publish({ term }));
    assert.equal((await t.call(s, 'POST', `/api/v1/nominations/${c.nominationId}/acceptances`)).status, 200);
  });

  it('T-WDR-02 a student declines an admission offer; the place is released and the offer cannot be accepted afterwards', async () => {
    const opp = await t.publish({ places: 1 });
    const { nominationId } = await admitted('stu-0002', opp);
    const s = await t.login('stu-0002');
    assert.equal((await t.call(s, 'POST', `/api/v1/nominations/${nominationId}/declinations`)).body.status, 'DECLINED');
    assert.equal((await t.call(await coord(), 'GET', `/api/v1/opportunities/${opp}/places`)).body.activeNominations, 0);
    assert.equal((await t.call(s, 'POST', `/api/v1/nominations/${nominationId}/acceptances`)).body.code, 'INVALID_STATE');
    assert.equal((await t.call(await t.login('stu-0001'), 'POST', `/api/v1/nominations/${nominationId}/declinations`)).status, 404);
  });
});
