import { DependencyUnavailable } from '../../domain/errors';
import type { NotificationPort } from '../../domain/ports';
import type { SimSwitchStore } from './sim-state';

/**
 * Simulated notification gateway. In demo it prints; in tests it records or fails on demand.
 * With a `store` (API and worker processes) the failure switch is shared through the database;
 * without one (tests) it is the in-memory `failing` field.
 */
export class SimulatedNotifier implements NotificationPort {
  failing = false;
  readonly sent: Array<{ to: string; template: string; payload: Record<string, unknown> }> = [];
  constructor(private readonly log: boolean = false, private readonly store?: SimSwitchStore) {}

  async isFailing(): Promise<boolean> {
    return this.store ? (await this.store.get('notifier_failing', 'false')) === 'true' : this.failing;
  }

  async setFailing(failing: boolean): Promise<void> {
    this.failing = failing;
    if (this.store) await this.store.set('notifier_failing', String(failing));
  }

  async send(message: { to: string; template: string; payload: Record<string, unknown> }): Promise<void> {
    if (await this.isFailing()) throw new DependencyUnavailable('notification gateway down');
    this.sent.push(message);
    if (this.log) console.log(`[notify] to=${message.to} template=${message.template}`);
  }
}
