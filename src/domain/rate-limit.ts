const hour = 60 * 60 * 1_000;
const routineLimit = 200;
const globalLimit = 300;

export interface RoutineBudget {
  routineRemaining: number;
  routineLimit: number;
  globalRemaining: number;
  globalLimit: number;
}

interface Run {
  at: number;
  routineId: string;
}

export type RateLimitDecision = "accepted" | "global-limit" | "routine-limit" | "user-cooldown";

export class SlidingWindowRateLimit {
  private runs: Run[] = [];
  private lastUserRuns = new Map<string, number>();
  private latestTime = Number.NEGATIVE_INFINITY;

  constructor(private readonly userCooldownMs: number) {
    if (!Number.isFinite(userCooldownMs) || userCooldownMs < 0) {
      throw new RangeError("User cooldown must be a nonnegative finite duration");
    }
  }

  tryRun(routineId: string, userId: string, at: number): RateLimitDecision {
    return this.recordRun(routineId, at, userId);
  }

  tryRunWithoutUserCooldown(routineId: string, at: number): RateLimitDecision {
    return this.recordRun(routineId, at);
  }

  tryRetry(routineId: string, at: number): RateLimitDecision {
    return this.recordRun(routineId, at);
  }

  remaining(routineId: string, at: number): RoutineBudget {
    if (!Number.isFinite(at)) throw new RangeError("Run time must be finite");
    const now = Math.max(this.latestTime, at);
    const active = this.runs.filter((run) => run.at > now - hour);
    return {
      routineLimit,
      globalLimit,
      routineRemaining: routineLimit - active.filter((run) => run.routineId === routineId).length,
      globalRemaining: globalLimit - active.length,
    };
  }

  private recordRun(routineId: string, at: number, userId?: string): RateLimitDecision {
    if (!Number.isFinite(at)) throw new RangeError("Run time must be finite");
    const now = Math.max(this.latestTime, at);
    this.latestTime = now;
    this.runs = this.runs.filter((run) => run.at > now - hour);
    for (const [user, lastRun] of this.lastUserRuns) {
      if (lastRun <= now - this.userCooldownMs) this.lastUserRuns.delete(user);
    }
    if (this.runs.length >= globalLimit) return "global-limit";
    if (this.runs.filter((run) => run.routineId === routineId).length >= routineLimit) return "routine-limit";
    if (userId !== undefined && this.lastUserRuns.has(userId)) return "user-cooldown";

    this.runs.push({ routineId, at: now });
    if (userId !== undefined && this.userCooldownMs > 0) this.lastUserRuns.set(userId, now);
    return "accepted";
  }
}
