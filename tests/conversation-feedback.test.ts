import { afterEach, beforeEach, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import {
  AuthorizeOutboundTarget, ConversationFeedback, DispatchRoutineUseCase, HandleInboundMessageUseCase,
  MultiBotRoutingUseCase, SendReplyUseCase, type AgentDispatchRequest,
} from "../src/application/index.js";
import { SlidingWindowRateLimit, type InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const location = { kind: "guild", guildId: "guild", channelId: "channel" } as const;
const message: InboundMessage = {
  location, id: "m", createdAt: 0, authorId: "user", roleIds: [], content: "Hi", fromBot: false, mentionsBot: true,
};

function setup(options = {}, replyMode: "inline" | "thread" = "inline") {
  const chat = new FakeChatPlatform();
  chat.locations.set("channel", location);
  chat.locations.set("thread", { ...location, channelId: "thread", parentChannelId: "channel" });
  const settings = parseBotsConfig({ ...example, conversation: options }).conversation;
  const feedback = new ConversationFeedback(chat, settings);
  const allowlist = { guilds: { guild: { channelIds: ["channel"] } }, dmUserIds: ["user"] };
  const repository = new InMemoryConversationRepository();
  const authorize = new AuthorizeOutboundTarget(chat, repository, allowlist);
  const reply = new SendReplyUseCase(chat, authorize, undefined, feedback);
  const dispatch = vi.fn<(request: AgentDispatchRequest) => Promise<void>>().mockResolvedValue();
  const clock = { now: Date.now };
  const gateway = new DispatchRoutineUseCase(
    { dispatch }, clock, new SlidingWindowRateLimit(3000), new Map([["bot", "routine"]]), undefined, undefined, feedback,
  );
  const inbound = new HandleInboundMessageUseCase(
    chat, gateway, repository, clock, { allowlist, historyLimit: 0, bots: { bot: { replyMode } } },
    new MultiBotRoutingUseCase({ channels: {}, roles: {}, defaultBotId: "bot" }, ["bot"]), () => "session",
  );
  const pulses = () => chat.calls.filter(({ action }) => action === "typing").map(({ channelId }) => channelId);
  const reactions = () => chat.calls.filter(({ action }) => action === "react");
  return { inbound, reply, feedback, dispatch, chat, pulses, reactions, settings };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("refreshes every eight seconds by default and stops after delivery even without recap", async () => {
  const { inbound, reply, pulses, reactions, settings } = setup();
  expect(settings).toMatchObject({ autoReactions: false, typingTimeoutSeconds: 120 });
  await inbound.execute(message);
  expect(pulses()).toEqual(["channel"]);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(pulses()).toHaveLength(3);
  await reply.execute({ channelId: "channel", messageId: "m", content: "Hello" });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(pulses()).toHaveLength(3);
  expect(reactions()).toEqual([]);
});

it("types in the new thread but reacts to the original message only after admission and successful delivery", async () => {
  const { inbound, reply, pulses, reactions, chat, dispatch } = setup({ autoReactions: true }, "thread");
  await inbound.execute(message);
  expect(pulses()).toEqual(["channel", "thread"]);
  const input = { channelId: "thread", conversationKey: dispatch.mock.calls[0][0].conversation.key, content: "Done" };
  vi.spyOn(chat, "sendMessage").mockRejectedValueOnce(new Error("failed"));
  await expect(reply.execute(input)).rejects.toThrow("failed");
  expect(reactions()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(8000);
  expect(pulses().at(-1)).toBe("thread");
  await reply.execute(input);
  expect(reactions()).toEqual(["👀", "✅"].map((emoji) => ({
    action: "react", channelId: "channel", value: { messageId: "m", emoji },
  })));
  expect(vi.getTimerCount()).toBe(0);
});

it("shares refreshes across conversations but matches both key and message before stopping", async () => {
  const { inbound, reply, dispatch, pulses } = setup();
  await inbound.execute(message);
  await inbound.execute({ ...message, id: "second", authorId: "other" });
  const conversationKey = dispatch.mock.calls[0][0].conversation.key;
  await reply.execute({ channelId: "channel", conversationKey, messageId: "second", content: "Unrelated" });
  expect(vi.getTimerCount()).toBe(3);
  await vi.advanceTimersByTimeAsync(8000);
  expect(pulses()).toHaveLength(3);
  await reply.execute({ channelId: "channel", conversationKey, content: "First" });
  await vi.advanceTimersByTimeAsync(8000);
  expect(pulses()).toHaveLength(4);
  await reply.execute({ channelId: "channel", messageId: "second", content: "Second" });
  expect(vi.getTimerCount()).toBe(0);
});

it("expires DM typing and rejects out-of-range timeouts", async () => {
  for (const typingTimeoutSeconds of [0, 601, 1.5]) expect(() => setup({ typingTimeoutSeconds })).toThrow();
  const { inbound, pulses } = setup({ typingTimeoutSeconds: 9 });
  await inbound.execute({ ...message, location: { kind: "dm", channelId: "dm", userId: "user" } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(pulses()).toEqual(["dm", "dm"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("survives typing and reaction errors and clears timers on shutdown", async () => {
  const { inbound, chat, feedback, reply } = setup({ autoReactions: true });
  const typing = vi.spyOn(chat, "triggerTyping").mockRejectedValue(new Error("denied"));
  vi.spyOn(chat, "addReaction").mockRejectedValue(new Error("denied"));
  expect(await inbound.execute(message)).toBe("dispatched");
  await vi.advanceTimersByTimeAsync(16_000);
  expect(typing).toHaveBeenCalledTimes(3);
  await reply.execute({ channelId: "channel", messageId: "m", content: "Hi" });
  await inbound.execute({ ...message, id: "next" });
  feedback.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels failed dispatches and skips reactions and timers for rate-limited or denied messages", async () => {
  const { inbound, dispatch, reactions } = setup({ autoReactions: true });
  dispatch.mockRejectedValueOnce(new Error("offline"));
  await expect(inbound.execute(message)).rejects.toThrow("offline");
  expect(await inbound.execute({ ...message, id: "other" })).toBe("rate-limited");
  expect(await inbound.execute({ ...message, location: { ...location, channelId: "blocked" } })).toBe("ignored");
  expect(reactions()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps /ask typing without reacting to interactions and skips reminders", async () => {
  const { inbound, pulses, reactions, feedback } = setup({ autoReactions: true });
  await inbound.executeCommand(message);
  await vi.advanceTimersByTimeAsync(8000);
  expect(pulses()).toEqual(["thread", "thread"]);
  feedback.close();
  const reminder = setup({ autoReactions: true });
  await reminder.inbound.executeCommand(message, undefined, () => ({
    id: "reminder", routineId: "routine", userId: "user", content: "later", dueAt: 100,
  }));
  expect(reminder.pulses()).toEqual([]);
  expect([...reactions(), ...reminder.reactions()]).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
