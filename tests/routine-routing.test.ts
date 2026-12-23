import { describe, expect, it, vi } from "vitest";
import { DispatchRoutineUseCase, MultiBotRoutingUseCase, type AgentDispatchRequest } from "../src/application/index.js";
import { SlidingWindowRateLimit, type InboundMessage } from "../src/domain/index.js";

const message: InboundMessage = {
  id: "m", createdAt: 0, content: "hello", authorId: "u", roleIds: ["r"], fromBot: false, mentionsBot: true,
  location: { kind: "guild", guildId: "g", channelId: "thread", parentChannelId: "parent" },
};

function request(botId: string, channelId = "thread", userId = "u"): AgentDispatchRequest {
  return {
    message, history: [], receivedAt: 0,
    conversation: { botId, userId, key: "key", conversationId: "test-conversation-id", target: { kind: "guild", guildId: "g", channelId } },
  };
}

const routines = new Map([["bot-a", "one"], ["alias-a", "one"], ["bot-b", "two"]]);

describe("routine routing and dispatch", () => {
  it("uses explicit bot, channel, role, then default and rejects unknown explicit names", () => {
    const routing = new MultiBotRoutingUseCase(
      { channels: { parent: "bot-a" }, roles: { r: "bot-b" }, defaultBotId: "default" },
      ["bot-a", "bot-b", "default", "explicit"],
    );
    expect(routing.execute(message, "explicit")).toBe("explicit");
    expect(routing.execute(message, "unknown")).toBeUndefined();
    expect(routing.execute(message)).toBe("bot-a");
    const other = { ...message, location: { kind: "guild", guildId: "g", channelId: "other" } as const };
    expect(routing.execute(other)).toBe("bot-b");
    expect(routing.execute({ ...other, roleIds: [] })).toBe("default");
  });

  it("enforces cooldown across a user's channels and expires against the clock port", async () => {
    let now = 0;
    const webhook = { dispatch: vi.fn(async () => {}) };
    const useCase = new DispatchRoutineUseCase(webhook, { now: () => now }, new SlidingWindowRateLimit(500), routines);
    await useCase.dispatch(request("bot-a"));
    await expect(useCase.dispatch(request("bot-b", "other"))).rejects.toMatchObject({ decision: "user-cooldown" });
    now = 500;
    await useCase.dispatch(request("bot-b", "other"));
    expect(webhook.dispatch).toHaveBeenCalledTimes(2);
  });

  it("counts retries and shared routine aliases against hourly caps", async () => {
    let now = 0;
    const webhook = { dispatch: vi.fn(async (input: AgentDispatchRequest) => input.beforeRetry?.()) };
    const useCase = new DispatchRoutineUseCase(webhook, { now: () => now }, new SlidingWindowRateLimit(0), routines);
    for (let i = 0; i < 100; i++) await useCase.dispatch(request("bot-a"));
    await expect(useCase.dispatch(request("alias-a"))).rejects.toMatchObject({ decision: "routine-limit" });
    for (let i = 0; i < 50; i++) await useCase.dispatch(request("bot-b"));
    await expect(useCase.dispatch(request("bot-b"))).rejects.toMatchObject({ decision: "global-limit" });
    now = 3_600_000;
    await useCase.dispatch(request("alias-a"));
    expect(webhook.dispatch).toHaveBeenCalledTimes(151);
  });

  it("serializes the same destination across bots and releases it after a failure", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const dispatch = vi.fn(async ({ conversation }: AgentDispatchRequest) => {
      if (conversation.botId === "bot-a") {
        await blocked;
        throw new Error("first failed");
      }
    });
    const useCase = new DispatchRoutineUseCase({ dispatch }, { now: () => 0 }, new SlidingWindowRateLimit(0), routines);

    const first = expect(useCase.dispatch(request("bot-a"))).rejects.toThrow("first failed");
    const second = useCase.dispatch(request("bot-b"));
    await useCase.dispatch(request("bot-b", "independent"));
    expect(dispatch.mock.calls.map(([input]) => input.conversation.target.channelId)).toEqual(["thread", "independent"]);
    release();
    await Promise.all([first, second]);
    expect(dispatch.mock.calls.map(([input]) => input.conversation.botId)).toEqual(["bot-a", "bot-b", "bot-b"]);
  });
});
