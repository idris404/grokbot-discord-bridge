import { describe, expect, it, vi } from "vitest";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import {
  AskUseCase, DispatchRoutineUseCase, HandleInboundMessageUseCase, MultiBotRoutingUseCase,
  RemindUseCase, RotateConversationUseCase, StatusUseCase, type AgentDispatchRequest, type SlashCommandContext,
} from "../src/application/index.js";
import { SlidingWindowRateLimit } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const time = Date.parse("2030-01-01T00:00:00Z");
const context: SlashCommandContext = {
  interactionId: "i", userId: "u", roleIds: ["member"], createdAt: time,
  location: { kind: "guild", guildId: "guild", channelId: "channel" },
};

function setup() {
  const chat = new FakeChatPlatform();
  const conversations = new InMemoryConversationRepository();
  const allowlist = {
    dmUserIds: ["u"], guilds: { guild: { channelIds: ["channel", "role-channel"], roleIds: ["member"] } },
  };
  const routing = new MultiBotRoutingUseCase({
    channels: { channel: "channel-bot" }, roles: { member: "role-bot" }, defaultBotId: "default",
  }, ["channel-bot", "role-bot", "default", "explicit"]);
  const dispatch = vi.fn<(input: AgentDispatchRequest) => Promise<void>>().mockResolvedValue();
  const clock = { now: () => time };
  const gateway = new DispatchRoutineUseCase(
    { dispatch }, clock, new SlidingWindowRateLimit(0),
    new Map([["channel-bot", "channel-routine"], ["role-bot", "role-routine"], ["default", "default-routine"], ["explicit", "extra-routine"]]),
  );
  let nextId = 0;
  const newId = () => `id-${++nextId}`;
  const inbound = new HandleInboundMessageUseCase(chat, gateway, conversations, clock, { allowlist, historyLimit: 2 }, routing, newId);
  return {
    chat, conversations, dispatch,
    ask: new AskUseCase(inbound),
    remind: new RemindUseCase(inbound, conversations, routing, gateway, allowlist, clock),
    rotate: new RotateConversationUseCase(conversations, routing, allowlist, clock, newId),
    status: new StatusUseCase(conversations, routing, gateway, allowlist),
  };
}

describe("slash command use cases", () => {
  it("uses explicit, channel, role and default routes and types in the guild thread or DM", async () => {
    const { ask, chat, dispatch } = setup();
    const roleLocation = { kind: "guild", guildId: "guild", channelId: "role-channel" } as const;
    const dm = { kind: "dm", channelId: "dm", userId: "u" } as const;
    expect(await ask.execute(context, "chosen", "explicit")).toBe("dispatched");
    await ask.execute(context, "channel prompt");
    await ask.execute({ ...context, location: roleLocation }, "role prompt");
    await ask.execute({ ...context, location: dm }, "dm prompt");
    expect(dispatch.mock.calls.map(([input]) => input.conversation.botId)).toEqual(["explicit", "channel-bot", "role-bot", "default"]);
    expect(dispatch.mock.calls[0][0].message).toMatchObject({ content: "chosen", mentionsBot: false });
    expect(chat.calls.filter(({ action }) => action === "typing").map(({ channelId }) => channelId)).toEqual([
      "thread", "thread", "thread", "dm",
    ]);
  });

  it("persists a structured reminder before dispatch and targets the selected route", async () => {
    const { remind, dispatch, conversations, chat } = setup();
    dispatch.mockImplementationOnce(async ({ reminder }) => {
      expect(reminder).toBeDefined();
      expect(conversations.reminders.get("i")).toEqual(reminder);
    });
    expect(await remind.execute(context, "in 10 minutes", "Stretch", "explicit")).toEqual({
      state: "dispatched", dueAt: time + 600_000,
    });
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      conversation: { botId: "explicit", target: { channelId: "thread" } },
      history: [],
      reminder: { id: "i", userId: "u", routineId: "extra-routine", content: "Stretch", dueAt: time + 600_000 },
    });
    expect(chat.calls.some(({ action }) => action === "history")).toBe(false);
  });

  it("accepts absolute times with an offset and rejects unsupported, past and invalid calendar times", async () => {
    const { remind, dispatch } = setup();
    for (const invalid of ["tomorrow morning", "2029-12-31T23:59Z", "2030-02-30T00:00Z", "2030-01-01T02:00", "in 0m", "in 9999999999999d"]) {
      expect(await remind.execute(context, invalid, "message")).toEqual({ state: "invalid-reminder" });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(await remind.execute(context, "2030-01-01T02:00+01:00", "message")).toEqual({
      state: "dispatched", dueAt: time + 3_600_000,
    });
  });

  it("rejects unauthorized and unknown routes without contacting Discord or dispatching", async () => {
    const { ask, remind, status, chat, dispatch, conversations } = setup();
    const denied = { ...context, roleIds: [] };
    expect(await ask.execute(denied, "blocked")).toBe("ignored");
    expect(await ask.execute(context, "unknown", "unknown")).toBe("ignored");
    expect(await remind.execute(denied, "in 2m", "blocked")).toEqual({ state: "ignored" });
    expect(await status.execute(denied)).toEqual({ state: "denied" });
    expect(chat.calls).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(conversations.reminders.size).toBe(0);
  });

  it("reports the actual hourly usage and rotates the explicit route from its thread", async () => {
    const { ask, status, rotate, dispatch } = setup();
    await ask.execute(context, "first", "explicit");
    const { target } = dispatch.mock.calls[0][0].conversation;
    const current = { ...context, location: target };
    expect(await status.execute(current)).toEqual({
      state: "ready", botId: "explicit", conversationId: "id-1",
      budget: { routineRemaining: 199, routineLimit: 200, globalRemaining: 299, globalLimit: 300 },
    });
    expect(await rotate.execute(current)).toBe("rotated");
    expect(await status.execute(current)).toMatchObject({ conversationId: "id-2", botId: "explicit" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
