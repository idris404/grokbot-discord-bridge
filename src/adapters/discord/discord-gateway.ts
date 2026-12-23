import {
  ApplicationIntegrationType, ChannelType, Client, Events, GatewayIntentBits, InteractionContextType,
  MessageFlags, Partials, type Channel, type ChatInputCommandInteraction, type Message,
} from "discord.js";
import type { ChatPlatformPort, RotateConversationInput, RotationResult } from "../../application/index.js";
import { chunkMessage, type ChatLocation, type ChatMessage, type InboundMessage } from "../../domain/index.js";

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

function toChatMessage(message: Message): ChatMessage {
  return {
    id: message.id,
    authorId: message.author.id,
    content: message.content,
    createdAt: message.createdTimestamp,
  };
}

const rotationFeedback: Record<RotationResult, string> = {
  rotated: "Started a new Grok conversation.",
  "no-conversation": "No active conversation here. Send the bot a message first.",
  denied: "This conversation is not allowed.",
};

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
    rotateConversation: (input: RotateConversationInput) => Promise<RotationResult>,
  ): Promise<void> {
    this.client.on(Events.Error, onError);
    this.client.on(Events.MessageCreate, (message) => {
      const location = locationOf(message.channel);
      if (!location) return;
      const botId = this.client.user?.id;
      const mentionsBot = botId !== undefined &&
        (message.content.includes(`<@${botId}>`) || message.content.includes(`<@!${botId}>`)) &&
        message.mentions.users.has(botId);
      void handleMessage({
        ...toChatMessage(message),
        location,
        roleIds: message.member ? [...message.member.roles.cache.keys()] : [],
        mentionsBot,
        fromBot: message.author.bot || message.system || message.webhookId !== null,
      }).catch(onError);
    });
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "new") return;
      void this.handleNewCommand(interaction, rotateConversation).catch(onError);
    });
    try {
      await this.client.login(token);
      if (!this.client.isReady()) await new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
      const application = this.client.application;
      if (!application) throw new Error("Discord application is unavailable");
      await application.commands.create({
        name: "new",
        description: "Start a new Grok conversation",
        integrationTypes: [ApplicationIntegrationType.GuildInstall],
        contexts: [InteractionContextType.Guild, InteractionContextType.BotDM],
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private async handleNewCommand(
    interaction: ChatInputCommandInteraction,
    rotateConversation: (input: RotateConversationInput) => Promise<RotationResult>,
  ): Promise<void> {
    await interaction.deferReply(interaction.inGuild() ? { flags: MessageFlags.Ephemeral } : {});
    let result: RotationResult;
    try {
      const channel = interaction.channel ?? await this.client.channels.fetch(interaction.channelId);
      const location = channel ? locationOf(channel) : undefined;
      const member = interaction.member;
      const roleIds = member ? (Array.isArray(member.roles) ? member.roles : [...member.roles.cache.keys()]) : [];
      result = location ? await rotateConversation({ location, userId: interaction.user.id, roleIds }) : "denied";
    } catch (error) {
      await interaction.editReply("Could not start a new conversation.");
      throw error;
    }
    await interaction.editReply(rotationFeedback[result]);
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

  async fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]> {
    const channel = await this.getChannel(location);
    const messages = await channel.messages.fetch({ limit });
    return [...messages.values()].map(toChatMessage).sort((a, b) => a.createdAt - b.createdAt);
  }

  async getOrCreateThread(message: InboundMessage): Promise<ChatLocation> {
    const channel = await this.getChannel(message.location);
    if (channel.isThread()) return message.location;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      throw new Error("Discord channel cannot start message threads");
    }
    const source = await channel.messages.fetch(message.id);
    // Discord assigns the source message ID to its thread.
    const existing = await this.client.channels.fetch(source.id).catch(() => null);
    const thread = existing?.isThread() && existing.parentId === channel.id
      ? existing
      : await source.startThread({ name: `Grok • ${source.id}` });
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
      await channel.send({
        content: chunk,
        reply: index === 0 && replyToMessageId ? { messageReference: replyToMessageId, failIfNotExists: true } : undefined,
      });
    }
  }
}
