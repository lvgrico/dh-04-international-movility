import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { createApp } from '../src/http/app';
import type { Deps } from '../src/application/deps';
import { retryPendingEligibility } from '../src/application/eligibility-service';
import { processOutbox } from '../src/application/outbox-worker';
import { startWorkerLoop } from '../src/application/worker-loop';
import { MockSis, ValidatingSis } from '../src/infrastructure/adapters/mock-sis';
import { SimulatedNotifier } from '../src/infrastructure/adapters/notifiers';
import { DbSimulatorState } from '../src/infrastructure/adapters/sim-state';
import { startTestApp, TEST_APP_URL, trials, type TestApp } from './helpers';

/**
 * Two "processes" built the way src/main.ts and src/worker.ts build them: each has its own pool, its own
 * MockSis and its own SimulatedNotifier, and they only share the database (Evaluation 3 limitation L-8).
 */
function simulatedProcess() {
  const pool = new pg.Pool({ connectionString: TEST_APP_URL, max: 5 });
  const store = new DbSimulatorState(pool);
  const sis = new MockSis(store);
  const notifier = new SimulatedNotifier(false, store);
  const deps: Deps = {
    pool, sis: new ValidatingSis(sis), notifier, clock: () => new Date(),
    config: { offerWindowDays: 14, sisTimeoutMs: 1000 },
  };
  return { pool, sis, notifier, deps };
}

let t: TestApp;
let api: ReturnType<typeof simulatedProcess>;
let worker: ReturnType<typeof simulatedProcess>;
let server: Server;
let apiBase: string;

before(async () => {
  t = await startTestApp();               // clean, seeded database + login helpers
  api = simulatedProcess();
  worker = simulatedProcess();
  const app = createApp({ deps: api.deps, simulators: { sis: api.sis, notifier: api.notifier } });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await api.pool.end();
  await worker.pool.end();
  await t.close();
});

async function onApi(token: string | null, method: string, path: string, body?: unknown) {
  const r = await fetch(apiBase + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

/** Submit a fresh application through the API process; returns its id and the eligibility outcome it got. */
async function submitThroughApi(student: string, opportunityId: string) {
  const s = await t.login(student);                  // sessions live in the shared database
  const d = await onApi(s, 'POST', '/api/v1/applications', { opportunityId, statement: 'Measuring the simulated SIS recovery.' });
  const sub = await onApi(s, 'POST', `/api/v1/applications/${d.body.applicationId}/submissions`);
  return { id: d.body.applicationId as string, outcome: sub.body.eligibility.outcome as string };
}

async function outcomeOf(applicationId: string): Promise<string> {
  const r = await t.admin.query(
    'SELECT outcome FROM eligibility_check WHERE application_id=$1 ORDER BY check_id DESC LIMIT 1', [applicationId]);
  return r.rows[0].outcome;
}

describe('simulator state shared between the API and the worker (E3 limitation L-8)', () => {
  it('T-SIM-01 the SIS outage switched on the API is seen by a separate worker, which only validates after the SIS is back', async () => {
    const opp = await t.publish();
    assert.equal((await onApi(null, 'POST', '/sim/sis', { mode: 'down' })).status, 200);
    assert.equal(await worker.sis.currentMode(), 'down', 'the worker reads the switch from the database');
    assert.deepEqual((await onApi(null, 'GET', '/sim/state')).body, { sisMode: 'down', notifierFailing: false });

    const { id, outcome } = await submitThroughApi('stu-0001', opp);
    assert.equal(outcome, 'PENDING_VALIDATION');
    assert.equal(await retryPendingEligibility(worker.deps, { force: true }), 0, 'the worker also sees the outage');
    assert.equal(await outcomeOf(id), 'PENDING_VALIDATION');

    await onApi(null, 'POST', '/sim/sis', { mode: 'ok' });
    assert.equal(await retryPendingEligibility(worker.deps, { force: true }), 1);
    assert.equal(await outcomeOf(id), 'ELIGIBLE');
  });

  it('T-SIM-02 the notifier failure switched on the API is seen by the worker; an unknown SIS mode is refused', async () => {
    await processOutbox(worker.deps, { force: true });                 // drain earlier events
    await onApi(null, 'POST', '/sim/notifier', { failing: true });
    assert.equal(await worker.notifier.isFailing(), true);
    const opp = await t.publish();
    await t.readyApplication('stu-0002', opp);                         // produces outbox events
    const failed = await processOutbox(worker.deps, { force: true });
    assert.ok(failed.failed >= 1 && failed.delivered === 0, 'the worker could not deliver while the gateway is down');

    await onApi(null, 'POST', '/sim/notifier', { failing: false });
    assert.ok((await processOutbox(worker.deps, { force: true })).delivered >= 1);

    const bad = await onApi(null, 'POST', '/sim/sis', { mode: 'banana' });
    assert.equal(bad.status, 422);
    assert.equal(await worker.sis.currentMode(), 'ok', 'a refused switch changes nothing');
  });
});

describe('QS-03 recovery target measured on the regular worker schedule (E3 limitation L-7)', () => {
  it('T-INT-04 without forcing retries, a check pending during a SIS outage is validated within 60 s after the SIS is back', async (ctx) => {
    const n = trials('SIS_TRIALS', 1);
    const opp = await t.publish({ places: n });
    const loop = startWorkerLoop(worker.deps);                         // same loop and interval as src/worker.ts
    const measured: number[] = [];
    try {
      for (let i = 0; i < n; i++) {
        await api.sis.setMode('down');
        const { id, outcome } = await submitThroughApi('stu-0001', opp);
        assert.equal(outcome, 'PENDING_VALIDATION');

        await new Promise((r) => setTimeout(r, 2500 + Math.random() * 2000));  // the worker retries and fails meanwhile
        assert.equal(await outcomeOf(id), 'PENDING_VALIDATION', 'still pending while the SIS is down');

        const t0 = Date.now();
        await api.sis.setMode('ok');
        while ((await outcomeOf(id)) === 'PENDING_VALIDATION') {
          assert.ok(Date.now() - t0 <= 60_000, 'QS-03 target exceeded: not validated within 60 s');
          await new Promise((r) => setTimeout(r, 100));
        }
        measured.push(Date.now() - t0);
        assert.equal(await outcomeOf(id), 'ELIGIBLE');
      }
    } finally {
      await loop.stop();
      await api.sis.setMode('ok');
    }
    const sorted = [...measured].sort((a, b) => a - b);
    ctx.diagnostic(`SIS recovery over ${n} trial(s): min ${sorted[0]} ms, max ${sorted[sorted.length - 1]} ms (target 60000 ms)`);
  });
});
