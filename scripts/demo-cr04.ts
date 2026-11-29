// Scripted demonstration of change request CR-04 (Destination Suspension and Emergency Mobility Replanning)
// against a RUNNING server (npm start, ENABLE_SIMULATORS=true).
export {};   // a module: keeps its helpers separate from scripts/demo.ts
// Prerequisite: `npm run db:reset` so the synthetic seed is in its initial state (run it again before repeating).
const BASE = process.env.BASE_URL ?? 'http://localhost:3000';

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const login = async (subject: string) => (await call(null, 'POST', '/api/v1/auth/login', { subject })).body.token as string;
const title = (t: string) => console.log(`\n=== ${t} ===`);
const show = (label: string, r: { status: number; body: any }, pick?: (b: any) => unknown) =>
  console.log(`${label.padEnd(52)} -> HTTP ${r.status}  ${JSON.stringify(pick ? pick(r.body) : r.body)}`);
const err = (b: any) => ({ code: b.code, detail: b.detail });

async function ready(student: string, opp: string, statement = 'I want to study abroad to broaden my engineering skills.') {
  const s = await login(student);
  const id = (await call(s, 'POST', '/api/v1/applications', { opportunityId: opp, statement })).body.applicationId as string;
  return advance(student, id);
}
async function advance(student: string, id: string) {
  const s = await login(student);
  const sub = await call(s, 'POST', `/api/v1/applications/${id}/submissions`);
  if (sub.body.eligibility?.outcome !== 'ELIGIBLE') throw new Error(`${student} not eligible: ${JSON.stringify(sub.body)}`);
  await call(await login('adv-01'), 'POST', `/api/v1/applications/${id}/triage`, { decision: 'ACCEPT' });
  const acad = student === 'stu-0003' ? 'acad-bus' : 'acad-eng';
  await call(await login(acad), 'POST', `/api/v1/applications/${id}/academic-decisions`, { decision: 'APPROVED' });
  return id;
}
const state = async (student: string, app: string) => (await call(await login(student), 'GET', `/api/v1/applications/${app}/status`)).body;

async function main() {
  const coord = await login('coord-01');
  const MUNICH = 'OPP-2027-02';      // PARTNER-EU-018, 2027-S1, 2 places
  const CHILE = 'OPP-2027-01';       // PARTNER-LATAM-003, 2027-S1, 1 place
  const AALTO = 'OPP-2027-03';       // PARTNER-EU-022, 2027-S2, 1 place

  title('0. BEFORE the notice: three students at different stages for TU Munich (and Chile already full)');
  const ana = await ready('stu-0001', MUNICH);                                                  // ready for nomination
  const bruno = await ready('stu-0002', MUNICH);
  const nb = await call(coord, 'POST', `/api/v1/applications/${bruno}/nominations`, {});
  await call(coord, 'POST', `/api/v1/nominations/${nb.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });
  const carla = (await call(await login('stu-0003'), 'POST', '/api/v1/applications', { opportunityId: MUNICH, statement: 'Draft started before the notice.' })).body.applicationId;
  const chileHolder = await ready('stu-0003', CHILE);
  await call(coord, 'POST', `/api/v1/applications/${chileHolder}/nominations`, {});
  console.log(`Ana   ${ana}: READY_FOR_NOMINATION   Bruno ${bruno}: ADMITTED (offer open)   Carla ${carla}: DRAFT`);
  show('places at Universidad de Chile', await call(coord, 'GET', `/api/v1/opportunities/${CHILE}/places`));

  title('1. The institutional notice arrives (simulated source) and the coordinator registers it');
  const reg = await call(coord, 'POST', '/api/v1/disruptions', {
    sourceEventId: 'MOB-DISRUPTION-2026-014', scope: { partnerId: 'PARTNER-EU-018', academicPeriod: '2027-S1' },
    disruptionType: 'NOMINATIONS_SUSPENDED', effectiveAt: new Date(Date.now() - 60_000).toISOString(), expectedReviewDate: '2026-12-15',
    reasonCategory: 'TRAVEL_AND_OPERATIONAL_RISK', newApplicationsAllowed: false, newNominationsAllowed: false,
    internalNotes: 'INTERNAL: partner security briefing, risk level 4 - not for students',
    studentMessage: 'Your destination is temporarily suspended. Your application is kept and you can choose how to continue.',
  });
  const dis = reg.body.disruptionId as string;
  show('register notice MOB-DISRUPTION-2026-014', reg, (b) => ({ disruptionId: b.disruptionId, affected: b.affected.map((a: any) => `${a.applicationId}:${a.stageAtImpact}`) }));
  show('the same notice registered again (idempotent)', await call(coord, 'POST', '/api/v1/disruptions', { ...JSON.parse(JSON.stringify({
    sourceEventId: 'MOB-DISRUPTION-2026-014', scope: { partnerId: 'PARTNER-EU-018' }, disruptionType: 'NOMINATIONS_SUSPENDED',
    effectiveAt: new Date().toISOString(), reasonCategory: 'x', newApplicationsAllowed: false, newNominationsAllowed: false, studentMessage: 'x' })) }),
  (b) => ({ duplicate: b.duplicate, disruptionId: b.disruptionId }));

  title('2. CR-04-BR-01: no new nomination (nor new application) while the suspension is active');
  show('coordinator nominates Ana', await call(coord, 'POST', `/api/v1/applications/${ana}/nominations`, {}), err);
  show('Carla submits her draft', await call(await login('stu-0003'), 'POST', `/api/v1/applications/${carla}/submissions`), err);

  title('3. CR-04-BR-02/03/07: nothing is rejected; each stage gets its own options; students see the public message only');
  const sa = await state('stu-0001', ana);
  const sb = await state('stu-0002', bruno);
  show('Ana status', { status: 200, body: sa }, (b) => ({ state: b.application.workflowState, options: b.disruption.allowedOptions, message: b.disruption.message }));
  show('Bruno status', { status: 200, body: sb }, (b) => ({ state: b.application.workflowState, nomination: b.nomination.status, options: b.disruption.allowedOptions }));
  console.log(`internal notes visible to the student? ${JSON.stringify(sa).includes('INTERNAL') ? 'YES (error)' : 'no'}`);
  show('Ana tries to read the coordinator view', await call(await login('stu-0001'), 'GET', `/api/v1/disruptions/${dis}`), (b) => b.code);
  show('Bruno tries to accept his offer', await call(await login('stu-0002'), 'POST', `/api/v1/nominations/${nb.body.nominationId}/acceptances`), err);

  title('4. CR-04-BR-06: one notice per student; delivery and acknowledgement are tracked separately');
  await call(null, 'POST', '/sim/worker/run');
  show('Ana acknowledges the notice', await call(await login('stu-0001'), 'POST', `/api/v1/disruptions/${dis}/affected-applications/${ana}/acknowledgements`), (b) => b.acknowledgedAt);
  const v1 = await call(coord, 'GET', `/api/v1/disruptions/${dis}`);
  for (const a of v1.body.affected) console.log(`  ${a.applicationId}  ${a.studentSubject}  notice=${a.notice.state}  acknowledged=${a.notice.acknowledgedAt ? 'yes' : 'no'}`);

  title('5. CR-04-BR-04/05: Ana asks for an alternative; it is validated again and does NOT skip the quota');
  const alt1 = await call(await login('stu-0001'), 'POST', `/api/v1/applications/${ana}/alternatives`,
    { disruptionId: dis, opportunityId: CHILE, statement: 'Alternative destination after the suspension.' });
  show('alternative at Universidad de Chile', alt1, (b) => ({ applicationId: b.applicationId, state: b.workflowState, alternativeOf: b.alternativeOf, priorityReview: b.priorityReview }));
  await advance('stu-0001', alt1.body.applicationId);
  show('coordinator nominates the alternative (Chile is full)', await call(coord, 'POST', `/api/v1/applications/${alt1.body.applicationId}/nominations`, {}), err);
  show('Ana\'s original application is kept', { status: 200, body: await state('stu-0001', ana) }, (b) => ({ state: b.application.workflowState, case: b.disruption.caseStatus }));
  await call(await login('stu-0001'), 'POST', `/api/v1/applications/${alt1.body.applicationId}/withdrawals`, { reason: 'No place in Chile' });
  const alt2 = await call(await login('stu-0001'), 'POST', `/api/v1/applications/${ana}/alternatives`,
    { disruptionId: dis, opportunityId: AALTO, statement: 'Second alternative: Aalto University.' });
  await advance('stu-0001', alt2.body.applicationId);
  const n2 = await call(coord, 'POST', `/api/v1/applications/${alt2.body.applicationId}/nominations`, {});
  show('coordinator nominates the alternative at Aalto', n2, (b) => ({ status: b.status, label: b.label }));
  await call(coord, 'POST', `/api/v1/nominations/${n2.body.nominationId}/host-decisions`, { outcome: 'ADMITTED' });
  show('Ana accepts the Aalto offer', await call(await login('stu-0001'), 'POST', `/api/v1/nominations/${n2.body.nominationId}/acceptances`),
    (b) => ({ status: b.status, replacedApplication: b.replacedApplication }));
  show('Ana\'s original application afterwards', { status: 200, body: await state('stu-0001', ana) },
    (b) => ({ state: b.application.workflowState, reason: b.application.withdrawnReason, alternatives: b.alternatives.map((x: any) => `${x.applicationId}:${x.workflowState}`) }));

  title('6. CR-04-BR-08/09: lifting the suspension resumes nothing by itself; each case is reviewed first');
  const lift = await call(coord, 'POST', `/api/v1/disruptions/${dis}/status-changes`, { status: 'LIFTED', reason: 'Official notice withdrawn' });
  show('coordinator lifts the suspension', lift, (b) => b.statusChanges.map((c: any) => `${c.from ?? '-'}->${c.to} by ${c.changedBy}`));
  show('Bruno tries to accept right after the lift', await call(await login('stu-0002'), 'POST', `/api/v1/nominations/${nb.body.nominationId}/acceptances`), err);
  show('resume Bruno WITHOUT the partner confirmation', await call(coord, 'POST', `/api/v1/disruptions/${dis}/affected-applications/${bruno}/resumptions`, { studentIntentConfirmed: true }), err);
  show('resume Bruno after checking intent and partner', await call(coord, 'POST', `/api/v1/disruptions/${dis}/affected-applications/${bruno}/resumptions`,
    { studentIntentConfirmed: true, partnerConfirmed: true, note: 'Partner confirmed by e-mail' }), (b) => b.checks);
  show('Bruno accepts his offer', await call(await login('stu-0002'), 'POST', `/api/v1/nominations/${nb.body.nominationId}/acceptances`), (b) => b.status ?? b.code);

  title('7. Operational report for the Mobility Office');
  show('summary', await call(coord, 'GET', `/api/v1/disruptions/${dis}/summary`),
    (b) => ({ affected: b.affected, byCaseStatus: b.byCaseStatus, alternatives: b.alternatives, withdrawals: b.withdrawals, notices: b.notices, unresolved: b.unresolved }));
  console.log('\nThe Evaluation 3 flow (quota race, ineligible student, SIS outage, audit) is still shown by `npm run demo` after `npm run db:reset`.');
}

main().catch((e) => { console.error(e); process.exit(1); });
