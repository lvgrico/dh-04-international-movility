// Standalone worker process (C-WORKER): retries pending eligibility checks, expires offers and delivers the outbox.
// Same release and same database as the API (E2-ADR-002). The simulator switches (SIS mode, notifier failure)
// are read from the database, so `POST /sim/sis` and `POST /sim/notifier` on the API also reach this process.
import pg from 'pg';
import { startWorkerLoop, WORKER_INTERVAL_MS } from './application/worker-loop';
import { config } from './infrastructure/config';
import { MockSis, ValidatingSis } from './infrastructure/adapters/mock-sis';
import { SimulatedNotifier } from './infrastructure/adapters/notifiers';
import { DbSimulatorState } from './infrastructure/adapters/sim-state';

const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 3 });
const simState = new DbSimulatorState(pool);
const deps = {
  pool, sis: new ValidatingSis(new MockSis(simState)), notifier: new SimulatedNotifier(true, simState), clock: () => new Date(),
  config: { offerWindowDays: config.offerWindowDays, sisTimeoutMs: config.sisTimeoutMs },
};

startWorkerLoop(deps, {
  onTick: ({ eligibility, offersExpired, outbox }) => {
    if (eligibility || offersExpired || outbox.delivered || outbox.failed) console.log('[worker]', { eligibility, offersExpired, outbox });
  },
  onError: (e) => console.error('[worker] error', e),
});
console.log(`IMAMS worker started (every ${WORKER_INTERVAL_MS / 1000}s)`);
