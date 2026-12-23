import {
  dmPairingTtlMs,
  dmPairingUserCooldownMs,
  formatDmPairingPrompt,
  normalizePairingCode,
  type ChatLocation,
  type DmPairingRateLimit,
} from "../domain/index.js";
import type { ChatPlatformPort, ClockPort, DmPairingRepositoryPort } from "./ports.js";

export class DmPairingError extends Error {}

export class ChallengeDmPairingUseCase {
  private readonly ttlMs: number;
  private readonly userCooldownMs: number;

  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly repository: DmPairingRepositoryPort,
    private readonly clock: ClockPort,
    private readonly limiter: DmPairingRateLimit,
    private readonly generateCode: () => string,
    options: { ttlMs?: number; userCooldownMs?: number } = {},
  ) {
    this.ttlMs = options.ttlMs ?? dmPairingTtlMs;
    this.userCooldownMs = options.userCooldownMs ?? dmPairingUserCooldownMs;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1) {
      throw new RangeError("Pairing TTL must be a positive integer duration");
    }
    if (!Number.isFinite(this.userCooldownMs) || this.userCooldownMs < 0) {
      throw new RangeError("Pairing user cooldown must be a nonnegative finite duration");
    }
  }

  async execute(location: Extract<ChatLocation, { kind: "dm" }>): Promise<"pairing-sent" | "pairing-rate-limited" | "already-allowed"> {
    if (this.repository.isDmUserAllowed(location.userId)) return "already-allowed";

    const now = this.clock.now();
    const pending = this.repository.findPendingDmPairing(location.userId);
    if (pending && pending.expiresAt > now && this.userCooldownMs > 0 && pending.createdAt > now - this.userCooldownMs) {
      return "pairing-rate-limited";
    }
    if (this.limiter.tryIssue(location.userId, now) !== "accepted") {
      return "pairing-rate-limited";
    }

    const record = this.repository.saveDmPairingCode(location.userId, now, now + this.ttlMs, this.generateCode);
    await this.chat.sendMessage(location, formatDmPairingPrompt(record.code));
    return "pairing-sent";
  }
}

export class ApproveDmPairingUseCase {
  constructor(
    private readonly repository: DmPairingRepositoryPort,
    private readonly clock: ClockPort,
  ) {}

  async execute(rawCode: string): Promise<{ userId: string; approvedAt: number }> {
    const code = normalizePairingCode(rawCode);
    if (!code) throw new DmPairingError("Invalid DM pairing code");

    const result = this.repository.approveDmPairing(code, this.clock.now());
    if (result.status === "expired") throw new DmPairingError("DM pairing code has expired");
    if (result.status !== "approved") throw new DmPairingError("Invalid DM pairing code");
    return { userId: result.userId, approvedAt: result.approvedAt };
  }
}
