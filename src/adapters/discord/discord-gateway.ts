import {
  AttachmentBuilder, ChannelType, Client, DiscordAPIError, Events, GatewayIntentBits, MessageFlags, MessageType, Partials,
  RESTJSONErrorCodes, type Channel, type Message,
} from "discord.js";
import { MessageOwnershipError, type ChatPlatformPort } from "../../application/index.js";
import {
  chunkMessage, selectInboundAttachments, type ChatLocation, type ChatMessage, type InboundMessage, type OutboundFile,
} from "../../domain/index.js";

import { readAttachment } from "./read-attachment.js";
import { buildSlashCommands } from "./slash-commands.js";
import { handleSlashInteraction, type SlashCommandHandlers } from "./slash-handler.js";

function locationOf(channel: Channel): ChatLocation | undefined {
  if (channel.type === ChannelType.DM && channel.recipientId) {
    return { kind: "dm", channelId: channel.id, userId: channel.recipientId };
  }
  if (channel.isThread() && channel.parentId) {
    return {
      kind: "guild", channelId: channel.id, guildId: channel.guildId, parentChannelId: channel.parentId,
    };
  }
  if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) {
    return { kind: "guild", channelId: channel.id, guildId: channel.guildId };
  }
}

function displayName(message: Message): string {
  return message.member?.nickname ?? message.author.globalName ?? message.author.username;
}

function filesOf(message: Message) {
  const voice = message.flags?.has(MessageFlags.IsVoiceMessage);
  return message.attachments.map((file) => ({
    id: file.id, filename: file.name, sizeBytes: file.size, url: file.url,
    contentType: file.contentType ?? undefined,
    ...(voice ? { isVoiceMessage: true as const, durationSecs: file.duration ?? undefined } : {}),
  }));
}

function toChatMessage(message: Message) {
  return {
    id: message.id,
    authorId: message.author.id,
    authorName: displayName(message),
    content: message.content,
    createdAt: message.createdTimestamp,
  };
}

function isUnknownReplyReference(error: unknown): boolean {
  if (!(error instanceof DiscordAPIError)) return false;
  if (error.code === RESTJSONErrorCodes.UnknownMessage) return error.status === 400 || error.status === 404;
  if (error.code !== RESTJSONErrorCodes.InvalidFormBodyOrContentType || error.status !== 400) return false;

  const body = error.rawError as {
    errors?: { message_reference?: { _errors?: { code?: string }[] } };
  };
  const details = body.errors?.message_reference?._errors;
  return Array.isArray(details) && details.some((detail) => detail?.code === "MESSAGE_REFERENCE_UNKNOWN_MESSAGE");
}

export class DiscordGateway implements ChatPlatformPort {
  private readonly client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
    allowedMentions: { parse: [], repliedUser: false },
  });

  async connect(
    token: string,
    handleMessage: (message: InboundMessage) => Promise<unknown>,
    onError: () => void,
    commands: SlashCommandHandlers,
  ): Promise<void> {
    this.client.on(Events.Error, onError);
    this.client.on(Events.MessageCreate, (message) => {
      const fromBot = message.author.bot || message.system || message.webhookId !== null;
      const location = locationOf(message.channel) ?? (
        message.channel.type === ChannelType.DM && !fromBot
          ? { kind: "dm", channelId: message.channelId, userId: message.author.id } as const
          : undefined
      );
      if (!location) return;
      const botId = this.client.user?.id;
      const mentionsBot = botId !== undefined &&
        (message.content.includes(`<@${botId}>`) || message.content.includes(`<@!${botId}>`)) &&
        message.mentions.users.has(botId);
      const attachments = selectInboundAttachments(filesOf(message));
      void handleMessage({
        ...toChatMessage(message),
        location,
        roleIds: message.member ? [...message.member.roles.cache.keys()] : [],
        mentionsBot,
        ...(message.type === MessageType.Reply && message.reference?.channelId === location.channelId
          ? { referenceId: message.reference.messageId } : {}),
        fromBot,
        ...(attachments.length ? { attachments } : {}),
      }).catch(onError);
    });
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      void handleSlashInteraction(interaction, async () => {
        const channel = interaction.channel ?? await this.client.channels.fetch(interaction.channelId);
        return channel && channel.type !== ChannelType.PrivateThread ? locationOf(channel) : undefined;
      }, commands).catch(onError);
    });
    try {
      await this.client.login(token);
      if (!this.client.isReady()) await new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
      const application = this.client.application;
      if (!application) throw new Error("Discord application is unavailable");
      for (const command of buildSlashCommands()) await application.commands.create(command);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.client.destroy();
  }

  private async getChannel(location: ChatLocation) {
    const channel = await this.client.channels.fetch(location.channelId);
    if (!channel || !locationOf(channel) || !channel.isTextBased() || !channel.isSendable()) {
      throw new Error("Discord channel is unavailable");
    }
    return channel;
  }

  async openDm(userId: string): Promise<ChatLocation | undefined> {
    return locationOf(await this.client.users.createDM(userId));
  }

  async sendFile(location: ChatLocation, file: OutboundFile, content?: string): Promise<void> {
    const channel = await this.getChannel(location);
    await channel.send({
      content,
      files: [new AttachmentBuilder(Buffer.from(file.bytes), { name: file.filename })],
    });
  }

  async resolveLocation(channelId: string): Promise<ChatLocation | undefined> {
    const channel = await this.client.channels.fetch(channelId, { force: true });
    if (!channel || channel.type === ChannelType.PrivateThread) return undefined;
    return locationOf(channel);
  }

  async getMemberRoleIds(guildId: string, userId: string): Promise<readonly string[]> {
    const guild = await this.client.guilds.fetch(guildId);
    const member = await guild.members.fetch({ user: userId, force: true });
    return [...member.roles.cache.keys()];
  }

  async addReaction(location: ChatLocation, messageId: string, emoji: string): Promise<void> {
    const channel = await this.getChannel(location);
    const message = await channel.messages.fetch(messageId);
    await message.react(emoji);
  }

  private async ownMessage(location: ChatLocation, messageId: string) {
    const channel = await this.getChannel(location);
    const message = await channel.messages.fetch({ message: messageId, force: true, cache: false }).catch(() => null);
    const self = this.client.user?.id;
    if (!self || !message || message.channelId !== location.channelId || message.id !== messageId ||
      message.author.id !== self || message.webhookId !== null || message.system) {
      throw new MessageOwnershipError();
    }
    return message;
  }

  async editOwnMessage(location: ChatLocation, messageId: string, content: string): Promise<void> {
    const message = await this.ownMessage(location, messageId);
    await message.edit({ content, allowedMentions: { parse: [], repliedUser: false } });
  }

  async deleteOwnMessage(location: ChatLocation, messageId: string): Promise<void> {
    const message = await this.ownMessage(location, messageId);
    await message.delete();
  }

  async fetchAttachment(location: ChatLocation, messageId: string, attachmentId: string) {
    const channel = await this.getChannel(location);
    // Refresh signed URLs from Discord, never from tool arguments or a cached message.
    const message = await channel.messages.fetch({ message: messageId, force: true, cache: false });
    if (message.id !== messageId || message.channelId !== location.channelId) throw new Error("Message unavailable");
    return readAttachment(location.channelId, filesOf(message), attachmentId);
  }

  async fetchReference(location: ChatLocation, id: string) {
    try {
      const channel = await this.getChannel(location);
      const message = await channel.messages.fetch({ message: id, force: true });
      return {
        fromSelf: message.author.id === this.client.user?.id && message.webhookId === null,
        createdAt: message.createdTimestamp,
        message: {
          id: message.id, authorId: message.author.id, authorName: displayName(message),
          excerpt: Array.from(message.content).slice(0, 200).join(""), isBot: message.author.bot,
        },
      };
    } catch {
      // A deleted or inaccessible reference must not block the original trigger.
      return undefined;
    }
  }

  async fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]> {
    const channel = await this.getChannel(location);
    const messages = await channel.messages.fetch({ limit });
    return [...messages.values()].map((message) => {
      const attachments = selectInboundAttachments(filesOf(message)).map(
        ({ id, filename, contentType, isVoiceMessage, durationSecs }) =>
          ({ id, filename, contentType, isVoiceMessage, durationSecs }),
      );
      return { ...toChatMessage(message), ...(attachments.length ? { attachments } : {}) };
    }).sort((a, b) => a.createdAt - b.createdAt);
  }

  async getOrCreateThread(message: InboundMessage, origin: "message" | "command" = "message"): Promise<ChatLocation> {
    const channel = await this.getChannel(message.location);
    if (channel.isThread()) return message.location;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      throw new Error("Discord channel cannot start message threads");
    }
    const name = `Grok • ${message.id}`;
    if (origin === "command") {
      const thread = channel.type === ChannelType.GuildText
        ? await channel.threads.create({ name, type: ChannelType.PublicThread })
        : await (await channel.send("Grok conversation")).startThread({ name });
      const location = locationOf(thread);
      if (!location) throw new Error("Discord thread is unavailable");
      return location;
    }
    const source = await channel.messages.fetch(message.id);
    // Discord assigns the source message ID to its thread.
    const existing = await this.client.channels.fetch(source.id).catch(() => null);
    const thread = existing?.isThread() && existing.parentId === channel.id
      ? existing
      : await source.startThread({ name });
    const location = locationOf(thread);
    if (!location) throw new Error("Discord thread is unavailable");
    return location;
  }

  async triggerTyping(location: ChatLocation): Promise<void> {
    const channel = await this.getChannel(location);
    await channel.sendTyping();
  }

  async sendMessage(location: ChatLocation, content: string, replyToMessageId?: string): Promise<void> {
    const channel = await this.getChannel(location);
    for (const [index, chunk] of chunkMessage(content).entries()) {
      const reply = index === 0 && replyToMessageId
        ? { messageReference: replyToMessageId, failIfNotExists: true }
        : undefined;
      try {
        await channel.send({ content: chunk, reply });
      } catch (error) {
        if (!reply || !isUnknownReplyReference(error)) throw error;
        await channel.send({ content: chunk });
      }
    }
  }
}
