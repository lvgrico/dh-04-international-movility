import type { Pool } from 'pg';

export type SisMode = 'ok' | 'down' | 'malformed';
export type SimKey = 'sis_mode' | 'notifier_failing';

/** Where the simulator switches live. Without a store, each simulator keeps its switch in memory (tests). */
export interface SimSwitchStore {
  get(key: SimKey, fallback: string): Promise<string>;
  set(key: SimKey, value: string): Promise<void>;
}

/**
 * Simulator switches stored in the database (simulation only; closes Evaluation 3 limitation L-8).
 * The API process and the standalone worker (`npm run worker`) read the same rows, so a switch flipped
 * through `POST /sim/sis` or `POST /sim/notifier` is seen by both processes on their next call.
 */
export class DbSimulatorState implements SimSwitchStore {
  constructor(private readonly pool: Pool) {}

  async get(key: SimKey, fallback: string): Promise<string> {
    const r = await this.pool.query('SELECT value FROM sim_state WHERE key=$1', [key]);
    return r.rows[0]?.value ?? fallback;
  }

  async set(key: SimKey, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO sim_state(key, value) VALUES ($1,$2)
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, value]);
  }
}
