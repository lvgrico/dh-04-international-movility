// QS-03 measurement (closes Evaluation 3 limitation L-7): how long after the SIS comes back is a check that was
// left PENDING_VALIDATION during an outage validated, with the API and the standalone worker running as two
// separate processes (this also exercises the shared simulator state of L-8).
//
// Usage (PostgreSQL running, .env exported as in the README):
//   RESPONSABLE="Your Name" SIS_TRIALS=20 npm run measure:sis
//
// WARNING: resets the database in DATABASE_ADMIN_URL (schema + synthetic seed), like `npm run db:reset`.
// Writes evidence/sis-recovery.md with what / version / environment / execution / result.
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import pg from 'pg';
import { migrate } from '../src/infrastructure/db/migrate';
import { config } from '../src/infrastructure/config';

const TRIALS = Number(process.env.SIS_TRIALS ?? 20);
const PORT = Number(process.env.MEASURE_PORT ?? 3100);
const TARGET_MS = 60_000;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sh(cmd: string, fallback: string): string {
  try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || fallback; } catch { return fallback; }
}

function start(name: string, entry: string): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, PORT: String(PORT), ENABLE_SIMULATORS: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
  return child;
}

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function main() {
  const executedAt = new Date().toISOString();
  console.log(`Resetting the database and starting the API (port ${PORT}) and the worker as separate processes...`);
  await migrate({ reset: true });

  const apiProc = start('api', 'src/main.ts');
  const workerProc = start('worker', 'src/worker.ts');
  const admin = new pg.Pool({ connectionString: config.adminUrl, max: 2 });
  const results: Array<{ trial: number; downMs: number; recoveryMs: number | null; ok: boolean }> = [];
  try {
    for (let i = 0; ; i++) {
      try { await fetch(`${BASE}/sim/state`); break; } catch { if (i > 100) throw new Error('API did not start'); await sleep(200); }
    }
    const token = (await call(null, 'POST', '/api/v1/auth/login', { subject: 'stu-0001' })).body.token as string;

    for (let trial = 1; trial <= TRIALS; trial++) {
      await call(null, 'POST', '/sim/sis', { mode: 'down' });
      const d = await call(token, 'POST', '/api/v1/applications', { opportunityId: 'OPP-2027-02', statement: 'QS-03 recovery measurement.' });
      const id = d.body.applicationId as string;
      const sub = await call(token, 'POST', `/api/v1/applications/${id}/submissions`);
      if (sub.body?.eligibility?.outcome !== 'PENDING_VALIDATION') throw new Error(`trial ${trial}: expected PENDING_VALIDATION, got ${JSON.stringify(sub.body)}`);

      const downMs = 2000 + Math.floor(Math.random() * 4000);          // outage length varies, so ticks are not aligned
      await sleep(downMs);
      const stillPending = (await call(token, 'GET', `/api/v1/applications/${id}/status`)).body.eligibility.outcome === 'PENDING_VALIDATION';

      const t0 = Date.now();
      await call(null, 'POST', '/sim/sis', { mode: 'ok' });
      let recoveryMs: number | null = null;
      while (Date.now() - t0 <= TARGET_MS + 30_000) {
        const outcome = (await call(token, 'GET', `/api/v1/applications/${id}/status`)).body.eligibility.outcome;
        if (outcome !== 'PENDING_VALIDATION') { recoveryMs = Date.now() - t0; break; }
        await sleep(100);
      }
      const ok = stillPending && recoveryMs !== null && recoveryMs <= TARGET_MS;
      results.push({ trial, downMs, recoveryMs, ok });
      console.log(`trial ${String(trial).padStart(2)}  outage ${downMs} ms  recovery ${recoveryMs ?? 'TIMEOUT'} ms  ${ok ? 'OK' : stillPending ? 'FAIL' : 'FAIL (worker validated during the outage)'}`);
    }

    const pgVersion = (await admin.query('SHOW server_version')).rows[0].server_version as string;
    const times = results.map((r) => r.recoveryMs).filter((x): x is number => x !== null).sort((a, b) => a - b);
    const pct = (p: number) => times[Math.min(times.length - 1, Math.ceil((p / 100) * times.length) - 1)];
    const passed = results.every((r) => r.ok);
    const commit = sh('git rev-parse --short HEAD', 'unknown');
    const dirty = sh('git status --porcelain --untracked-files=no', '') ? ' (with uncommitted changes)' : '';
    const tag = sh('git describe --tags --exact-match', '');
    const who = process.env.RESPONSABLE ?? sh('git config user.name', '[NOT SET: run with RESPONSABLE="Name"]');

    const md = `# Evidence — QS-03 SIS recovery time (Evaluation 3 limitation L-7)

| Field | Value |
|---|---|
| What | QS-03: after a SIS outage, a submission left \`PENDING_VALIDATION\` is validated automatically within **60 s** of the SIS coming back. Also checks that the separate worker process sees the outage (shared simulator state, L-8). |
| Version | commit \`${commit}\`${tag ? ` · tag \`${tag}\`` : ''}${dirty} |
| Environment | Node ${process.version} · PostgreSQL ${pgVersion} · ${os.platform()} ${os.release()} · API and worker as **separate processes** · SIS and notification gateway **simulated** · synthetic seed (\`stu-0001\`, \`OPP-2027-02\`) |
| Execution | \`RESPONSABLE="${who}" SIS_TRIALS=${TRIALS} npm run measure:sis\` · ${executedAt} · ${who} |
| Result | **${passed ? 'PASS' : 'FAIL'}** — ${results.length} trials · min ${times[0] ?? '-'} ms · median ${times.length ? pct(50) : '-'} ms · p95 ${times.length ? pct(95) : '-'} ms · max ${times[times.length - 1] ?? '-'} ms (target ≤ ${TARGET_MS} ms) |

How a trial works: the SIS simulator is switched to \`down\` through the API; a new application is submitted (\`PENDING_VALIDATION\`); the outage lasts 2–6 s (random, so worker ticks are not aligned) and the check must still be pending at its end; then the SIS is switched back to \`ok\` (t0) and the status is polled every 100 ms until the eligibility is no longer pending (t1). Recovery = t1 − t0, so values carry ±100 ms of polling error.

Why the times are small: the worker runs every 2 s (\`src/application/worker-loop.ts\`) and a failed check is retried 5 s after each failed attempt (\`RETRY_SECONDS\` in \`src/application/eligibility-service.ts\`), so the expected worst case is about 7 s. The Evaluation 2 design proposed a 5/10/20/30 s backoff; the implemented fixed 5 s interval is a documented divergence.

Limits: one machine, simulated SIS, no load. This measures the retry schedule, not the latency of a real SIS.

| Trial | Outage (ms) | Recovery (ms) | Result |
|---|---|---|---|
${results.map((r) => `| ${r.trial} | ${r.downMs} | ${r.recoveryMs ?? 'timeout'} | ${r.ok ? 'OK' : 'FAIL'} |`).join('\n')}
`;
    mkdirSync('evidence', { recursive: true });
    writeFileSync('evidence/sis-recovery.md', md);
    console.log(`\n${passed ? 'PASS' : 'FAIL'}: min ${times[0]} ms, median ${pct(50)} ms, max ${times[times.length - 1]} ms. Written to evidence/sis-recovery.md`);
    if (!passed) process.exitCode = 1;
  } finally {
    apiProc.kill();
    workerProc.kill();
    await admin.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
