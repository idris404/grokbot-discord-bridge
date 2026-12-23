import type {
  ConversationRepositoryPort,
  DmPairingApprovalResult,
  DmPairingRecord,
  DmPairingRepositoryPort,
  PendingDmPairingRecord,
} from "../../application/index.js";
import { normalizePairingCode, type Conversation, type Reminder } from "../../domain/index.js";
import { hashPairingCode } from "../pairing-code-hash.js";

export class InMemoryConversationRepository implements ConversationRepositoryPort, DmPairingRepositoryPort {
  private readonly conversations = new Map<string, Conversation>();
  readonly reminders = new Map<string, Reminder>();
  readonly pairedDmUsers = new Map<string, number>();
  private readonly pairingCodes = new Map<string, PendingDmPairingRecord>();
  private readonly pending = new Map<string, Promise<Conversation>>();

  async find(key: string): Promise<Conversation | undefined> {
    return this.conversations.get(key);
  }

  async listByTarget(channelId: string, userId: string): Promise<Conversation[]> {
    return this.readByTarget(channelId, userId);
  }

  private readByTarget(channelId: string, userId: string): Conversation[] {
    return [...this.conversations.values()].filter((item) => item.target.channelId === channelId && item.userId === userId);
  }

  async bind(key: string, botId: string, explicit: boolean, newId: () => string): Promise<Conversation> {
    const current = this.conversations.get(key);
    if (!current) throw new Error("Cannot bind a missing conversation");
    const candidates = this.readByTarget(current.target.channelId, current.userId);
    const selected = candidates.find((candidate) => candidate.botId === botId) ?? current;
    const updated: Conversation = {
      ...selected, botId,
      conversationId: selected.botId === botId ? selected.conversationId : newId(),
    };
    delete updated.bindingMode;
    if (explicit) updated.bindingMode = "explicit";
    if (explicit || current.bindingMode === "explicit") {
      for (const candidate of candidates) {
        if (candidate.key === selected.key || candidate.bindingMode !== "explicit") continue;
        const routed = { ...candidate };
        delete routed.bindingMode;
        this.conversations.set(routed.key, routed);
      }
    }
    this.conversations.set(updated.key, updated);
    return updated;
  }

  saveReminder(reminder: Reminder): void {
    this.reminders.set(reminder.id, reminder);
  }

  async findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined> {
    return [...this.conversations.values()].find((conversation) =>
      conversation.target.channelId === channelId && conversation.userId === userId && conversation.botId === botId);
  }

  async rotate(key: string, conversationId: string, at: number): Promise<boolean> {
    const current = this.conversations.get(key);
    if (!current) return false;
    this.conversations.set(key, { ...current, conversationId, historySince: at });
    return true;
  }

  async getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation> {
    const existing = this.conversations.get(key) ?? this.pending.get(key);
    if (existing) return existing;

    const pending = Promise.resolve().then(create).then((conversation) => {
      this.conversations.set(key, conversation);
      return conversation;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
    return pending;
  }

  isDmUserAllowed(userId: string): boolean {
    return this.pairedDmUsers.has(userId);
  }

  findPendingDmPairing(userId: string): PendingDmPairingRecord | undefined {
    for (const record of this.pairingCodes.values()) {
      if (record.userId === userId) return { ...record };
    }
    return undefined;
  }

  saveDmPairingCode(userId: string, createdAt: number, expiresAt: number, generateCode: () => string): DmPairingRecord {
    for (const [codeHash, record] of this.pairingCodes) {
      if (record.expiresAt <= createdAt || record.userId === userId) this.pairingCodes.delete(codeHash);
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = normalizePairingCode(generateCode());
      const codeHash = code === undefined ? undefined : hashPairingCode(code);
      if (!code || !codeHash) throw new Error("Generated DM pairing code is invalid");
      if (this.pairingCodes.has(codeHash)) continue;
      const pending: PendingDmPairingRecord = { codeHash, userId, createdAt, expiresAt };
      this.pairingCodes.set(codeHash, pending);
      return { ...pending, code };
    }
    throw new Error("Could not allocate a unique DM pairing code");
  }

  approveDmPairing(code: string, now: number): DmPairingApprovalResult {
    const codeHash = hashPairingCode(code);
    if (!codeHash) return { status: "invalid" };
    const existing = this.pairingCodes.get(codeHash);
    for (const [key, record] of this.pairingCodes) {
      if (record.expiresAt <= now) this.pairingCodes.delete(key);
    }
    if (!existing) return { status: "invalid" };
    if (existing.expiresAt <= now) return { status: "expired" };
    this.pairingCodes.delete(codeHash);
    if (!this.pairedDmUsers.has(existing.userId)) this.pairedDmUsers.set(existing.userId, now);
    return { status: "approved", userId: existing.userId, approvedAt: now };
  }
}
