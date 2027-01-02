import type { AgentUsage } from "../../agent-sdk-types.js";

export interface PiLikeSessionStats {
  tokens?: {
    input?: number | null;
    cacheRead?: number | null;
    output?: number | null;
  };
  cost?: number | null;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number | null;
  };
}

export interface UsagePollScheduler {
  schedulePoll(callback: () => void): () => void;
}

export interface SessionUsagePollerOptions<TStats extends PiLikeSessionStats> {
  readStats(): Promise<TStats>;
  /** Called when usage changes, with the stats it was read from. */
  onUsage(usage: AgentUsage, turnId: string | undefined, stats: TStats): void;
  onPollError(error: unknown): void;
  scheduler?: UsagePollScheduler;
}

function createScheduler(): UsagePollScheduler {
  return {
    schedulePoll: (callback) => {
      const timer = setTimeout(callback, 3_000);
      return () => clearTimeout(timer);
    },
  };
}

/** Provider counts are untrusted: a 1e999 JSON number parses to Infinity, and NaN would defeat the zero check and dedup below. */
function finiteCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function finiteContextCount(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toAgentUsage(stats: PiLikeSessionStats): AgentUsage | undefined {
  const inputTokens = finiteCount(stats.tokens?.input);
  const cachedInputTokens = finiteCount(stats.tokens?.cacheRead);
  const outputTokens = finiteCount(stats.tokens?.output);
  const totalCostUsd = finiteCount(stats.cost);
  const contextWindowMaxTokens = finiteContextCount(stats.contextUsage?.contextWindow);
  const contextWindowUsedTokens = finiteContextCount(stats.contextUsage?.tokens);

  if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    outputTokens === 0 &&
    totalCostUsd === 0 &&
    contextWindowMaxTokens === undefined &&
    contextWindowUsedTokens === undefined
  ) {
    return undefined;
  }

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalCostUsd,
    ...(typeof contextWindowMaxTokens === "number" ? { contextWindowMaxTokens } : {}),
    ...(typeof contextWindowUsedTokens === "number" ? { contextWindowUsedTokens } : {}),
  };
}

function isSameUsage(left: AgentUsage, right: AgentUsage): boolean {
  return (
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.outputTokens === right.outputTokens &&
    left.totalCostUsd === right.totalCostUsd &&
    left.contextWindowMaxTokens === right.contextWindowMaxTokens &&
    left.contextWindowUsedTokens === right.contextWindowUsedTokens
  );
}

export class SessionUsagePoller<TStats extends PiLikeSessionStats> {
  private readonly scheduler: UsagePollScheduler;
  private active = false;
  protected closed = false;
  private generation = 0;
  private cancelScheduledPoll: (() => void) | null = null;
  private lastUsage: AgentUsage | null = null;

  constructor(protected readonly options: SessionUsagePollerOptions<TStats>) {
    this.scheduler = options.scheduler ?? createScheduler();
  }

  startTurn(): void {
    if (this.closed || this.active) {
      return;
    }
    this.active = true;
    this.generation += 1;
    this.schedule(this.generation);
  }

  stopTurn(): void {
    this.active = false;
    this.invalidatePendingWork();
  }

  async completeTurn(turnId?: string): Promise<void> {
    if (this.closed) {
      return;
    }
    this.active = false;
    const completionGeneration = this.invalidatePendingWork();
    let stats: TStats;
    try {
      stats = await this.options.readStats();
    } catch {
      return;
    }
    if (this.closed || this.generation !== completionGeneration) {
      return;
    }
    this.publishUsage(stats, turnId);
  }

  close(): void {
    this.closed = true;
    this.active = false;
    this.invalidatePendingWork();
  }

  private invalidatePendingWork(): number {
    this.generation += 1;
    this.cancelScheduledPoll?.();
    this.cancelScheduledPoll = null;
    return this.generation;
  }

  private schedule(generation: number): void {
    this.cancelScheduledPoll = this.scheduler.schedulePoll(() => {
      this.cancelScheduledPoll = null;
      void this.poll(generation);
    });
  }

  private async poll(generation: number): Promise<void> {
    let stats: TStats;
    try {
      stats = await this.options.readStats();
    } catch (error) {
      try {
        if (this.active && !this.closed && this.generation === generation) {
          this.options.onPollError(error);
        }
      } finally {
        if (this.active && !this.closed && this.generation === generation) {
          this.schedule(generation);
        }
      }
      return;
    }
    try {
      if (this.active && !this.closed && this.generation === generation) {
        this.publishUsage(stats);
      }
    } finally {
      if (this.active && !this.closed && this.generation === generation) {
        this.schedule(generation);
      }
    }
  }

  private takeChangedUsage(usage: AgentUsage | undefined): AgentUsage | undefined {
    if (!usage || (this.lastUsage && isSameUsage(this.lastUsage, usage))) {
      return undefined;
    }
    this.lastUsage = usage;
    return usage;
  }

  protected publishUsage(stats: TStats, turnId?: string): void {
    const changedUsage = this.takeChangedUsage(toAgentUsage(stats));
    if (changedUsage) {
      this.options.onUsage(changedUsage, turnId, stats);
    }
  }
}
