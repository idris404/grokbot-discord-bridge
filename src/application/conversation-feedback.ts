import type { ChatLocation } from "../domain/index.js";
import type { AgentDispatchRequest, ChatPlatformPort } from "./ports.js";

interface PendingReply {
  key: string;
  messageId: string;
  origin?: ChatLocation;
  timeout: ReturnType<typeof setTimeout>;
}

interface ActiveChannel {
  pending: Set<PendingReply>;
  refresh: ReturnType<typeof setInterval>;
}

// Discord displays typing per channel. Match delivery more narrowly so a reply
// cannot end another user's activity in the same channel.
export class ConversationFeedback {
  private readonly channels = new Map<string, ActiveChannel>();
  private closed = false;

  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly settings: { typingTimeoutSeconds: number; autoReactions: boolean },
  ) {}

  start({ conversation, message, reminder, source }: AgentDispatchRequest) {
    if (this.closed || reminder) return;
    const { target, key } = conversation;
    const { channelId } = target;
    let channel = this.channels.get(channelId);
    if (!channel) {
      let sending = false;
      const pulse = async () => {
        if (sending) return;
        sending = true;
        try {
          await this.chat.triggerTyping(target);
        } catch {
          // Transient typing failures should not interrupt dispatch or future pulses.
        } finally {
          sending = false;
        }
      };
      const refresh = setInterval(pulse, 8_000);
      refresh.unref();
      channel = { pending: new Set(), refresh };
      this.channels.set(channelId, channel);
      // Guild messages already typed before history lookup. /ask typed in its destination.
      if (source !== "command" && (target.kind === "dm" || channelId !== message.location.channelId)) void pulse();
    }

    const origin = this.settings.autoReactions && source === "message" ? message.location : undefined;
    const cancel = () => this.remove(channelId, pending);
    const pending: PendingReply = {
      key, messageId: message.id, origin,
      timeout: setTimeout(cancel, this.settings.typingTimeoutSeconds * 1_000),
    };
    pending.timeout.unref();
    channel.pending.add(pending);
    if (origin) void this.chat.addReaction(origin, message.id, "👀").catch(() => {});
    return cancel;
  }

  delivered({ channelId, conversationKey, messageId }: {
    channelId: string; conversationKey?: string; messageId?: string;
  }) {
    const channel = this.channels.get(channelId);
    if (!channel || (!conversationKey && !messageId)) return;
    for (const pending of channel.pending) {
      if (conversationKey && conversationKey !== pending.key) continue;
      if (messageId && messageId !== pending.messageId) continue;
      this.remove(channelId, pending);
      if (pending.origin) void this.chat.addReaction(pending.origin, pending.messageId, "✅").catch(() => {});
      // A conversation-only reply acknowledges the oldest outstanding request.
      break;
    }
  }

  private remove(channelId: string, pending: PendingReply) {
    const channel = this.channels.get(channelId);
    if (!channel?.pending.delete(pending)) return;
    clearTimeout(pending.timeout);
    if (!channel.pending.size) {
      clearInterval(channel.refresh);
      this.channels.delete(channelId);
    }
  }

  close() {
    this.closed = true;
    for (const [channelId, channel] of this.channels) {
      for (const pending of channel.pending) this.remove(channelId, pending);
    }
  }
}
