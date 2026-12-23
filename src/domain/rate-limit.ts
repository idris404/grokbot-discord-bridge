const hour = 60 * 60 * 1_000;

interface Run {
  at: number;
  routineId: string;
  userId: string;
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
    if (!Number.isFinite(at)) throw new RangeError("Run time must be finite");
    const now = Math.max(this.latestTime, at);
    this.latestTime = now;
    this.runs = this.runs.filter((run) => run.at > now - hour);
    for (const [user, lastRun] of this.lastUserRuns) {
      if (lastRun <= now - this.userCooldownMs) this.lastUserRuns.delete(user);
    }
    if (this.runs.length >= 300) return "global-limit";
    if (this.runs.filter((run) => run.routineId === routineId).length >= 200) return "routine-limit";
    if (this.lastUserRuns.has(userId)) return "user-cooldown";

    this.runs.push({ routineId, userId, at: now });
    this.lastUserRuns.set(userId, now);
    return "accepted";
  }
}
