import { SessionUsagePoller, type UsagePollScheduler } from "../pi-shared/usage-poller.js";
import type { OmpSessionStats } from "./rpc-types.js";

export type OmpUsagePollScheduler = UsagePollScheduler;

export class OmpUsagePoller extends SessionUsagePoller<OmpSessionStats> {
  async refresh(): Promise<void> {
    let stats: OmpSessionStats;
    try {
      stats = await this.options.readStats();
    } catch (error) {
      if (!this.closed) this.options.onPollError(error);
      return;
    }
    if (!this.closed) this.publishUsage(stats);
  }
}
