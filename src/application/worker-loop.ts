import { retryPendingEligibility } from './eligibility-service';
import { expireOffers } from './offers';
import { processOutbox } from './outbox-worker';
import type { Deps } from './deps';

export const WORKER_INTERVAL_MS = 2000;

/** One pass of the background worker (C-WORKER): pending eligibility retry, offer expiry, outbox delivery. */
export async function runWorkerTick(deps: Deps) {
  const eligibility = await retryPendingEligibility(deps);
  const offersExpired = await expireOffers(deps);
  const outbox = await processOutbox(deps);
  return { eligibility, offersExpired, outbox };
}

/**
 * The worker's real schedule: one tick every `intervalMs`, never two at once. Used by `src/worker.ts`
 * and by the QS-03 timing test (T-INT-04), so the measured schedule is the one that runs in the demo.
 */
export function startWorkerLoop(
  deps: Deps,
  opts: { intervalMs?: number; onTick?: (r: Awaited<ReturnType<typeof runWorkerTick>>) => void; onError?: (e: unknown) => void } = {},
): { stop: () => Promise<void> } {
  let running: Promise<void> | null = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = runWorkerTick(deps)
      .then((r) => opts.onTick?.(r))
      .catch((e) => opts.onError?.(e))
      .finally(() => { running = null; });
  }, opts.intervalMs ?? WORKER_INTERVAL_MS);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (running) await running;
    },
  };
}
