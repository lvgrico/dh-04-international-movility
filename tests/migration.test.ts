import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/infrastructure/db/migrate';
import { TEST_ADMIN_URL, TEST_APP_URL } from './helpers';

/**
 * Rubric "Adaptar datos": an Evaluation 3 database (db/history/schema-e3.sql + seed-e3.sql, copied from tag
 * evaluation-3) with business data is upgraded in place by db/migrations/ and keeps that data.
 */
let admin: pg.Pool;
before(async () => { admin = new pg.Pool({ connectionString: TEST_ADMIN_URL, max: 2 }); });
after(async () => { await admin.end(); });

async function structure() {
  const cols = await admin.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema='public' ORDER BY table_name, column_name`);
  const cons = await admin.query(
    `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE connamespace='public'::regnamespace ORDER BY 1, 2`);
  const idx = await admin.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1, 2`);
  return { columns: cols.rows, constraints: cons.rows, indexes: idx.rows };
}

describe('upgrade of an Evaluation 3 database (db:upgrade)', () => {
  it('T-MIG-01 keeps the existing data, adapts it, can run twice, and ends with the same structure as a fresh install', async () => {
    await migrate({ reset: true, url: TEST_ADMIN_URL, schemaFile: 'history/schema-e3.sql', seedFile: 'history/seed-e3.sql' });
    // Evaluation 3 business data: a submitted application with its audit row
    await admin.query(`INSERT INTO application(application_id,opportunity_id,student_subject,statement,workflow_state,pinned_version_no,period_no)
                       VALUES ('APP-E3-0001','OPP-2027-01','stu-0001','Created with the Evaluation 3 version.','SUBMITTED',1,1)`);
    await admin.query(`INSERT INTO audit_event(application_id,target_type,target_id,actor_subject,action,correlation_id)
                       VALUES ('APP-E3-0001','application','APP-E3-0001','stu-0001','application.submitted','e3')`);

    await migrate({ upgrade: true, url: TEST_ADMIN_URL });
    await migrate({ upgrade: true, url: TEST_ADMIN_URL });          // idempotent

    const app = await admin.query(`SELECT workflow_state FROM application WHERE application_id='APP-E3-0001'`);
    assert.equal(app.rows[0].workflow_state, 'SUBMITTED', 'existing application kept as it was');
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM audit_event WHERE application_id='APP-E3-0001'`)).rows[0].n, 1);
    const docs = await admin.query(`SELECT DISTINCT required_document_types FROM requirement_version`);
    assert.deepEqual(docs.rows, [{ required_document_types: [] }], 'published opportunities get no new document requirements');
    const partner = await admin.query(`SELECT partner_id FROM opportunity WHERE opportunity_id='OPP-2027-02'`);
    assert.equal(partner.rows[0].partner_id, 'PARTNER-EU-018');
    const perms = await admin.query(`SELECT permissions FROM app_user WHERE subject='coord-01'`);
    assert.deepEqual(perms.rows[0].permissions, ['disruption.manage'], 'granted once, even after two runs');
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM affected_application`)).rows[0].n, 0, 'nothing is affected until a notice exists');

    const app_ = new pg.Pool({ connectionString: TEST_APP_URL, max: 1 });
    try {
      await app_.query(`SELECT value FROM sim_state WHERE key='sis_mode'`);   // the runtime role can use the new tables
      await assert.rejects(app_.query(`UPDATE audit_event SET action='x'`), /permission denied/, 'audit is still append-only');
    } finally { await app_.end(); }

    const upgraded = await structure();
    await migrate({ reset: true, url: TEST_ADMIN_URL, seed: false });   // fresh install from db/schema.sql
    const fresh = await structure();
    assert.deepEqual(upgraded.columns, fresh.columns, 'same columns, types, nullability and defaults');
    assert.deepEqual(upgraded.constraints, fresh.constraints, 'same constraints');
    assert.deepEqual(upgraded.indexes, fresh.indexes, 'same indexes');
  });
});
