import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { documentGaps } from '../src/domain/documents';
import { startTestApp, type TestApp } from './helpers';

let t: TestApp;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

const file = (text: string) => Buffer.from(text).toString('base64');

/** An application of `student` that is READY_FOR_NOMINATION on a fresh opportunity requiring PASSPORT and TRANSCRIPT. */
async function readyWithRequiredDocs(student: string, places = 1) {
  const opp = await t.publish({ places, requiredDocumentTypes: ['PASSPORT', 'TRANSCRIPT'] });
  const app = await t.readyApplication(student, opp);
  return { opp, app };
}

async function upload(student: string, app: string, documentType: string, extra: Record<string, unknown> = {}) {
  return t.call(await t.login(student), 'POST', `/api/v1/applications/${app}/documents`,
    { documentType, fileName: `${documentType.toLowerCase()}.pdf`, contentBase64: file(`synthetic ${documentType} ${Math.random()}`), ...extra });
}

async function decide(app: string, documentId: string, decision: 'ACCEPT' | 'REJECT', reason?: string, adviser = 'adv-01') {
  return t.call(await t.login(adviser), 'POST', `/api/v1/applications/${app}/documents/${documentId}/decisions`, { decision, reason });
}

const nominate = async (app: string) => t.call(await t.login('coord-01'), 'POST', `/api/v1/applications/${app}/nominations`, {});

describe('documents gate before nomination (BR-02, E2-ADR-008; closes E3 limitation L-3)', () => {
  it('T-DOC-00 rule: only the latest version counts; missing, pending, rejected and expired documents are gaps', () => {
    const gaps = documentGaps(['PASSPORT', 'TRANSCRIPT', 'LANGUAGE', 'VISA_LETTER'], [
      { documentType: 'PASSPORT', versionNo: 2, status: 'ACCEPTED', expiresOn: '2027-01-01' },
      { documentType: 'TRANSCRIPT', versionNo: 3, status: 'SUBMITTED', expiresOn: null },
      { documentType: 'LANGUAGE', versionNo: 1, status: 'ACCEPTED', expiresOn: '2026-01-01' },
    ], '2026-11-28');
    assert.deepEqual(gaps, [
      { documentType: 'TRANSCRIPT', reason: 'PENDING_REVIEW' },
      { documentType: 'LANGUAGE', reason: 'EXPIRED' },
      { documentType: 'VISA_LETTER', reason: 'MISSING' },
    ]);
    assert.deepEqual(documentGaps([], [], '2026-11-28'), [], 'an opportunity without required documents has no gaps');
  });

  it('T-DOC-01 the coordinator cannot nominate until every required document is accepted; the refusal leaves no nomination', async () => {
    const { app } = await readyWithRequiredDocs('stu-0001');

    const none = await nominate(app);
    assert.equal(none.status, 409);
    assert.equal(none.body.code, 'NOT_NOMINATABLE');
    assert.match(none.body.detail, /PASSPORT \(MISSING\)/);
    assert.match(none.body.detail, /TRANSCRIPT \(MISSING\)/);

    const passport = await upload('stu-0001', app, 'PASSPORT', { expiresOn: t.day(400) });
    const transcript = await upload('stu-0001', app, 'TRANSCRIPT');
    assert.equal((await decide(app, passport.body.documentId, 'ACCEPT')).status, 200);
    assert.equal((await decide(app, transcript.body.documentId, 'REJECT', 'Unsigned copy')).status, 200);

    const partial = await nominate(app);
    assert.equal(partial.body.code, 'NOT_NOMINATABLE');
    assert.match(partial.body.detail, /TRANSCRIPT \(REJECTED\)/);
    assert.doesNotMatch(partial.body.detail, /PASSPORT/);

    const v2 = await upload('stu-0001', app, 'TRANSCRIPT');
    assert.equal(v2.body.versionNo, 2);
    assert.equal((await nominate(app)).body.detail.includes('TRANSCRIPT (PENDING_REVIEW)'), true, 'a new version must be reviewed again');
    assert.equal((await decide(app, v2.body.documentId, 'ACCEPT')).status, 200);

    const ok = await nominate(app);
    assert.equal(ok.status, 201);
    const noms = await t.admin.query('SELECT count(*)::int AS n FROM nomination WHERE application_id=$1', [app]);
    assert.equal(noms.rows[0].n, 1, 'the three refused attempts created no nomination');
    const refusedAudit = await t.admin.query(`SELECT count(*)::int AS n FROM audit_event WHERE application_id=$1 AND action='nomination.created'`, [app]);
    assert.equal(refusedAudit.rows[0].n, 1, 'only the successful attempt is audited as a nomination');
  });

  it('T-DOC-02 versions are never overwritten: v1 stays with its review; the file bytes are hashed, not stored', async () => {
    const { app } = await readyWithRequiredDocs('stu-0002');
    const v1 = await upload('stu-0002', app, 'PASSPORT', { contentBase64: file('synthetic passport v1') });
    await decide(app, v1.body.documentId, 'REJECT', 'Blurred scan');
    const v2 = await upload('stu-0002', app, 'PASSPORT', { contentBase64: file('synthetic passport v2') });

    const list = await t.call(await t.login('stu-0002'), 'GET', `/api/v1/applications/${app}/documents`);
    assert.equal(list.status, 200);
    const passports = list.body.versions.filter((d: any) => d.documentType === 'PASSPORT');
    assert.deepEqual(passports.map((d: any) => [d.versionNo, d.status]), [[1, 'REJECTED'], [2, 'SUBMITTED']]);
    assert.equal(passports[0].reviewReason, 'Blurred scan');
    assert.notEqual(passports[0].sha256, passports[1].sha256);
    assert.deepEqual(list.body.required, ['PASSPORT', 'TRANSCRIPT']);

    const cols = await t.admin.query(`SELECT column_name FROM information_schema.columns WHERE table_name='document_version'`);
    assert.ok(!cols.rows.some((r) => /^(content|contents|file_content|bytes|blob|data)$/.test(r.column_name)), 'no column holds file contents');
    assert.equal((await decide(app, v1.body.documentId, 'ACCEPT')).body.code, 'INVALID_STATE', 'an older version cannot be accepted');
  });

  it('T-DOC-03 an accepted document that expires before the nomination no longer counts (BR-08)', async () => {
    const { app } = await readyWithRequiredDocs('stu-0001');
    for (const type of ['PASSPORT', 'TRANSCRIPT']) {
      const d = await upload('stu-0001', app, type, { expiresOn: t.day(10) });
      await decide(app, d.body.documentId, 'ACCEPT');
    }
    t.clock.offsetMs = 11 * 86_400_000;
    try {
      const r = await nominate(app);
      assert.equal(r.body.code, 'NOT_NOMINATABLE');
      assert.match(r.body.detail, /PASSPORT \(EXPIRED\)/);
    } finally { t.clock.offsetMs = 0; }
    assert.equal((await nominate(app)).status, 201, 'before the expiry date the same documents are valid');
  });

  it('T-DOC-04 access and validation: owner-only upload, assigned adviser only, reason to reject, only required types, no expired uploads', async () => {
    const { app } = await readyWithRequiredDocs('stu-0001');
    assert.equal((await upload('stu-0002', app, 'PASSPORT')).status, 404, 'another student cannot upload (existence concealed)');
    assert.equal((await upload('stu-0001', app, 'DIPLOMA')).body.code, 'VALIDATION_FAILED', 'only types required by the opportunity');
    assert.equal((await upload('stu-0001', app, 'PASSPORT', { expiresOn: t.day(-1) })).body.code, 'VALIDATION_FAILED', 'already expired');
    assert.equal((await upload('stu-0001', app, 'PASSPORT', { contentBase64: '' })).body.code, 'VALIDATION_FAILED', 'empty file');

    const d = await upload('stu-0001', app, 'PASSPORT');
    assert.equal(d.status, 201);
    assert.equal((await decide(app, d.body.documentId, 'REJECT')).body.code, 'VALIDATION_FAILED', 'reason is mandatory to reject');
    await t.admin.query(`INSERT INTO app_user(subject,display_name,role) VALUES ('adv-02','Adviser Two','adviser') ON CONFLICT DO NOTHING`);
    assert.equal((await decide(app, d.body.documentId, 'ACCEPT', undefined, 'adv-02')).status, 403, 'adviser not assigned to the opportunity');
    const student = await t.call(await t.login('stu-0001'), 'POST', `/api/v1/applications/${app}/documents/${d.body.documentId}/decisions`, { decision: 'ACCEPT' });
    assert.equal(student.status, 403, 'a student cannot review documents');
    assert.equal((await t.call(await t.login('stu-0002'), 'GET', `/api/v1/applications/${app}/documents`)).status, 404);
  });

  it('T-DOC-05 regression: an opportunity without required documents is nominated exactly as in Evaluation 3, and the status names the gaps', async () => {
    const opp = await t.publish();
    const app = await t.readyApplication('stu-0002', opp);
    assert.equal((await nominate(app)).status, 201);

    const { app: withDocs } = await readyWithRequiredDocs('stu-0001');
    const st = await t.call(await t.login('stu-0001'), 'GET', `/api/v1/applications/${withDocs}/status`);
    assert.deepEqual(st.body.documents.gaps.map((g: any) => g.documentType), ['PASSPORT', 'TRANSCRIPT']);
    assert.match(st.body.nextAction, /Required documents pending: PASSPORT \(MISSING\)/);
  });
});
