import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import {
  HandleInboundMessageUseCase, MultiBotRoutingUseCase, RemindUseCase, StatusUseCase, type AgentDispatchRequest,
} from "../src/application/index.js";
import type { BotRouting, ChatLocation, InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const guild = { kind: "guild", guildId: "test-guild", channelId: "test-channel" } as const;
const thread = { ...guild, parentChannelId: guild.channelId, channelId: "test-thread" };
const dm = { kind: "dm", channelId: "test-dm", userId: "test-user" } as const;
const userId = dm.userId;
const allowlist = { dmUserIds: [userId], guilds: { [guild.guildId]: { channelIds: [guild.channelId] } } };

let repository: SqliteRepository | undefined;
afterEach(() => {
  repository?.close();
  repository = undefined;
});

function fixture(location: ChatLocation) {
  const conversations = new SqliteRepository(new DatabaseSync(":memory:"));
  repository = conversations;
  const dispatches: AgentDispatchRequest[] = [];
  let session = 0;
  let messageCount = 0;
  const clock = { now: () => 10_000 };
  const chat = new FakeChatPlatform();
  const message: InboundMessage = {
    id: "test-message", authorId: userId, content: "test content", createdAt: 0,
    location, roleIds: ["test-role"], mentionsBot: true, fromBot: false,
  };

  function withRoutes(routes: Partial<BotRouting>, botIds = ["bot-a", "bot-b"]) {
    const routing = new MultiBotRoutingUseCase({ channels: {}, roles: {}, ...routes }, botIds);
    const inbound = new HandleInboundMessageUseCase(
      chat, { dispatch: async (request) => { dispatches.push(request); } }, conversations, clock,
      { allowlist, historyLimit: 0 }, routing, () => `test-session-${++session}`,
    );
    const routines = { routineIdFor: (botId: string) => `routine-${botId}`, remainingBudget: () => undefined };
    return {
      send: (explicit?: string) => inbound.execute({ ...message, id: `test-message-${++messageCount}` }, explicit),
      remind: () => new RemindUseCase(inbound, routines, allowlist, clock).execute({
        location, userId, roleIds: message.roleIds, createdAt: 0, interactionId: "test-reminder",
      }, "in 2 minutes", "test reminder"),
      status: () => new StatusUseCase(conversations, routing, routines, allowlist).execute({
        location, userId, roleIds: message.roleIds,
      }),
    };
  }

  return { conversations, dispatches, withRoutes, last: () => dispatches.at(-1)!.conversation };
}

describe.each([
  { name: "thread", location: thread },
  { name: "DM", location: dm },
  { name: "inline guild channel", location: guild },
])("$name routing bindings", ({ location }) => {
  it("follows a new default and updates the persisted mapping in place", async () => {
    const { conversations, withRoutes, last } = fixture(location);
    await withRoutes({ defaultBotId: "bot-a" }).send();
    const before = last();
    const next = withRoutes({ defaultBotId: "bot-b" });
    expect(await next.status()).toMatchObject({ botId: "bot-b", conversationId: undefined });
    expect(await next.send()).toBe("dispatched");
    const after = last();
    expect(after).toMatchObject({ key: before.key, botId: "bot-b", target: location });
    expect(after.conversationId).not.toBe(before.conversationId);
    expect(after.bindingMode).toBeUndefined();
    expect(await conversations.listByTarget(location.channelId, userId)).toEqual([after]);
    await withRoutes({ defaultBotId: "bot-a" }).send();
    expect(last()).toMatchObject({ key: before.key, botId: "bot-a" });
  });

  it("keeps an explicit bot while configured and retires it when removed", async () => {
    const { conversations, withRoutes, last } = fixture(location);
    expect(await withRoutes({ defaultBotId: "bot-b" }).send("bot-a")).toBe("dispatched");
    const chosen = last();
    expect(chosen.bindingMode).toBe("explicit");
    expect(await withRoutes({ defaultBotId: "bot-b" }).send()).toBe("dispatched");
    expect(last()).toEqual(chosen);

    const reduced = withRoutes({ defaultBotId: "bot-b" }, ["bot-b"]);
    expect(await reduced.send()).toBe("dispatched");
    expect(await conversations.find(chosen.key)).toMatchObject({ botId: "bot-b", target: location });
    expect(last().bindingMode).toBeUndefined();
    expect(last().key).toBe(chosen.key);
    await withRoutes({ defaultBotId: "bot-b" }).send();
    expect(last().botId).toBe("bot-b");
  });
});

it("uses the current parent-channel route for a routed thread", async () => {
  const { withRoutes, last, conversations } = fixture(thread);
  await withRoutes({ channels: { [guild.channelId]: "bot-a" }, defaultBotId: "bot-b" }).send();
  const key = last().key;
  await withRoutes({ channels: { [guild.channelId]: "bot-b" }, defaultBotId: "bot-a" }).send();
  expect(await conversations.find(key)).toMatchObject({ botId: "bot-b", target: thread });
});

it("keeps a winning role-route binding explicit", async () => {
  const { withRoutes, last } = fixture(thread);
  await withRoutes({ roles: { "test-role": "bot-a" }, defaultBotId: "bot-b" }).send();
  expect(last()).toMatchObject({ botId: "bot-a", bindingMode: "explicit" });
  await withRoutes({ defaultBotId: "bot-b" }).send();
  expect(last().botId).toBe("bot-a");
});

it("uses the current routine for automatic reminders without setting an explicit binding", async () => {
  const { withRoutes, last, dispatches, conversations } = fixture(dm);
  await withRoutes({ defaultBotId: "bot-a" }).remind();
  const key = last().key;
  expect(last().bindingMode).toBeUndefined();
  await withRoutes({ defaultBotId: "bot-b" }).remind();
  expect(last()).toMatchObject({ key, botId: "bot-b" });
  expect(dispatches.at(-1)?.reminder).toMatchObject({ routineId: "routine-bot-b", conversationKey: key });
  expect(conversations.listReminders(key)).toHaveLength(1);
});

it("reuses the current bot's existing mapping and retires a removed explicit binding without deleting data", async () => {
  const { conversations, withRoutes, last } = fixture(dm);
  conversations.save({
    key: "existing-b", botId: "bot-b", conversationId: "saved-b", userId, target: dm,
  });
  conversations.save({
    key: "existing-a", botId: "bot-a", conversationId: "saved-a", userId, target: dm, bindingMode: "explicit",
  });
  await withRoutes({ defaultBotId: "bot-b" }, ["bot-b"]).send();
  expect(last()).toMatchObject({ key: "existing-b", conversationId: "saved-b", botId: "bot-b" });
  const retained = await conversations.find("existing-a");
  expect(retained?.bindingMode).toBeUndefined();
  expect(retained?.conversationId).toBe("saved-a");
  await withRoutes({ defaultBotId: "bot-b" }).send();
  expect(last().botId).toBe("bot-b");
});
