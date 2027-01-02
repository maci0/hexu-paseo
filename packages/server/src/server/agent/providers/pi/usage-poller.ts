import { SessionUsagePoller, type UsagePollScheduler } from "../pi-shared/usage-poller.js";
import type { PiSessionStats } from "./rpc-types.js";

export type PiUsagePollScheduler = UsagePollScheduler;

export class PiUsagePoller extends SessionUsagePoller<PiSessionStats> {}
