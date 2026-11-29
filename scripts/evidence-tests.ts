// Runs the whole test suite with the evidence settings and writes evidence/test-run.md with what / version /
// environment / execution (command, date, responsible) / result, as the Evaluation 4 rubric asks.
//
// Usage (PostgreSQL running, .env exported as in the README):
//   RESPONSABLE="Your Name" npm run evidence:tests
import { spawnSync, execSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import pg from 'pg';
import { config } from '../src/infrastructure/config';

const TRIALS = { QUOTA_TRIALS: '100', ACCEPT_TRIALS: '50', DIS_TRIALS: '20', ALT_TRIALS: '20', SIS_TRIALS: '3' };

function sh(cmd: string, fallback: string): string {
  try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || fallback; } catch { return fallback; }
}

async function main() {
  const files = readdirSync('tests').filter((f) => f.endsWith('.test.ts')).sort().map((f) => `tests/${f}`);
  const startedAt = new Date();
  console.log(`Running ${files.length} test files with ${Object.entries(TRIALS).map(([k, v]) => `${k}=${v}`).join(' ')} ...`);
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', '--test-reporter=spec', ...files], {
    env: { ...process.env, ...TRIALS }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '');
  const seconds = Math.round((Date.now() - startedAt.getTime()) / 1000);
  const count = (label: string) => Number(new RegExp(`(?:ℹ|#) ${label} (\\d+)`).exec(output)?.[1] ?? NaN);
  const tests = count('tests'), pass = count('pass'), fail = count('fail');

  let pgVersion = 'unknown';
  try {
    const c = new pg.Client({ connectionString: config.adminUrl });
    await c.connect(); pgVersion = (await c.query('SHOW server_version')).rows[0].server_version; await c.end();
  } catch { /* reported as unknown */ }
  const commit = sh('git rev-parse --short HEAD', 'unknown');
  const dirty = sh('git status --porcelain --untracked-files=no', '') ? ' (with uncommitted changes)' : '';
  const tag = sh('git describe --tags --exact-match', '');
  const who = process.env.RESPONSABLE ?? sh('git config user.name', '[NOT SET: run with RESPONSABLE="Name"]');
  const passed = run.status === 0 && fail === 0 && pass === tests;

  const md = `# Evidence — complete test run

| Field | Value |
|---|---|
| What | All automated tests (${files.length} files): Evaluation 3 regression + Evaluation 4 changes (documents, simulator state, CR-04 rules BR-01..09, alternatives, lifting, outbox, migration). Expected: every test passes. |
| Version | commit \`${commit}\`${tag ? ` · tag \`${tag}\`` : ''}${dirty} |
| Environment | Node ${process.version} · PostgreSQL ${pgVersion} · ${os.platform()} ${os.release()} · real PostgreSQL and real HTTP; SIS, notification gateway and identity **simulated**; synthetic data |
| Execution | \`RESPONSABLE="${who}" npm run evidence:tests\` (${Object.entries(TRIALS).map(([k, v]) => `${k}=${v}`).join(', ')}) · ${startedAt.toISOString()} · ${seconds} s · ${who} |
| Result | **${passed ? 'PASS' : 'FAIL'}** — ${tests} tests · ${pass} passed · ${fail} failed |

Concurrency tests repeat each race the number of times shown above; a pass is a sample of interleavings, not a proof (limitation L-4).

## Raw output

\`\`\`text
${output.trim()}
\`\`\`
`;
  mkdirSync('evidence', { recursive: true });
  writeFileSync('evidence/test-run.md', md);
  console.log(`${passed ? 'PASS' : 'FAIL'}: ${pass}/${tests} passed, ${fail} failed, ${seconds} s. Written to evidence/test-run.md`);
  if (!passed) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
