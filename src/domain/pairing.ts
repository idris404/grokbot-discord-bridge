export const dmPairingAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const dmPairingCodeLength = 6;
export const dmPairingTtlMs = 10 * 60 * 1_000;
export const dmPairingUserCooldownMs = 60 * 1_000;
export const dmPairingHourlyUserLimit = 5;
export const dmPairingHourlyGlobalLimit = 30;

const hour = 60 * 60 * 1_000;
const pairingCodePattern = /^[A-Z0-9]{6}$/;

export function normalizePairingCode(raw: string): string | undefined {
  const normalized = raw.trim().toUpperCase();
  return pairingCodePattern.test(normalized) ? normalized : undefined;
}

export function pairingCodeFromBytes(bytes: Uint8Array): string {
  if (bytes.length < dmPairingCodeLength) {
    throw new RangeError(`Expected at least ${dmPairingCodeLength} random bytes`);
  }
  let code = "";
  for (let index = 0; index < dmPairingCodeLength; index++) {
    code += dmPairingAlphabet[bytes[index] & 31];
  }
  return code;
}

export function formatDmPairingPrompt(code: string): string {
  const normalized = normalizePairingCode(code);
  if (!normalized) throw new Error("Invalid DM pairing code");
  return `DM access is not enabled for your Discord account yet. Share pairing code \`${normalized}\` with the bridge owner to approve access. This code expires in 10 minutes.`;
}

export type DmPairingRateLimitDecision = "accepted" | "user-cooldown" | "user-limit" | "global-limit";

export interface DmPairingRateLimitOptions {
  userCooldownMs?: number;
  hourlyUserLimit?: number;
  hourlyGlobalLimit?: number;
}

interface PairingAttempt {
  userId: string;
  at: number;
}

export class DmPairingRateLimit {
  private readonly userCooldownMs: number;
  private readonly hourlyUserLimit: number;
  private readonly hourlyGlobalLimit: number;
  private attempts: PairingAttempt[] = [];
  private lastByUser = new Map<string, number>();
  private latestTime = Number.NEGATIVE_INFINITY;

  constructor(options: DmPairingRateLimitOptions = {}) {
    this.userCooldownMs = options.userCooldownMs ?? dmPairingUserCooldownMs;
    this.hourlyUserLimit = options.hourlyUserLimit ?? dmPairingHourlyUserLimit;
    this.hourlyGlobalLimit = options.hourlyGlobalLimit ?? dmPairingHourlyGlobalLimit;
    if (!Number.isFinite(this.userCooldownMs) || this.userCooldownMs < 0) {
      throw new RangeError("Pairing user cooldown must be a nonnegative finite duration");
    }
    if (!Number.isSafeInteger(this.hourlyUserLimit) || this.hourlyUserLimit < 1) {
      throw new RangeError("Pairing hourly user limit must be a positive integer");
    }
    if (!Number.isSafeInteger(this.hourlyGlobalLimit) || this.hourlyGlobalLimit < 1) {
      throw new RangeError("Pairing hourly global limit must be a positive integer");
    }
  }

  tryIssue(userId: string, at: number): DmPairingRateLimitDecision {
    if (!Number.isFinite(at)) throw new RangeError("Pairing time must be finite");
    const now = Math.max(this.latestTime, at);
    this.latestTime = now;
    this.attempts = this.attempts.filter((attempt) => attempt.at > now - hour);
    for (const [user, lastAttempt] of this.lastByUser) {
      if (lastAttempt <= now - this.userCooldownMs) this.lastByUser.delete(user);
    }

    if (this.lastByUser.has(userId)) return "user-cooldown";
    if (this.attempts.filter((attempt) => attempt.userId === userId).length >= this.hourlyUserLimit) {
      return "user-limit";
    }
    if (this.attempts.length >= this.hourlyGlobalLimit) return "global-limit";

    this.attempts.push({ userId, at: now });
    if (this.userCooldownMs > 0) this.lastByUser.set(userId, now);
    return "accepted";
  }
}
