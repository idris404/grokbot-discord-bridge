import { createHash, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RoutineDeliveryError, type AgentDispatchRequest, type ClockPort, type RoutineWebhookPort } from "../../application/index.js";
import type { RoutineWebhookConfig } from "../config/bridge-config.js";
import { ConfigurationError } from "../config/configuration-error.js";

function retryAfterMs(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

function requireSecret(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (!value?.trim() || value.startsWith("replace-with-")) {
    throw new ConfigurationError(`Missing routine webhook secret (${name})`);
  }
  return value;
}

function prepareAuth(
  auth: RoutineWebhookConfig["auth"],
  env: Readonly<Record<string, string | undefined>>,
): (headers: Headers, body: string) => void {
  if (auth.type === "none") return () => {};
  if (auth.type === "hmac-sha256") {
    const secret = requireSecret(env, auth.secretEnv);
    return (headers, body) => headers.set("X-Grok-Signature", createHmac("sha256", secret).update(body).digest("hex"));
  }

  const secret = requireSecret(env, auth.tokenEnv);
  const name = auth.type === "bearer" ? "Authorization" : auth.name;
  const value = auth.type === "bearer" ? `Bearer ${secret}` : secret;
  try {
    new Headers({ [name]: value });
  } catch {
    throw new ConfigurationError("Invalid routine webhook credential");
  }
  return (headers) => headers.set(name, value);
}

export class RoutineWebhookGateway implements RoutineWebhookPort {
  private readonly routes: ReadonlyMap<string, {
    webhook: RoutineWebhookConfig;
    applyAuth: ReturnType<typeof prepareAuth>;
  }>;

  constructor(
    bots: Readonly<Record<string, { webhook: RoutineWebhookConfig }>>,
    env: Readonly<Record<string, string | undefined>>,
    private readonly clock: ClockPort,
    private readonly send: typeof fetch = fetch,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {
    this.routes = new Map(Object.entries(bots).map(([id, { webhook }]) => [
      id, { webhook, applyAuth: prepareAuth(webhook.auth, env) },
    ]));
  }

  async dispatch(request: AgentDispatchRequest, fallbackBotId?: string): Promise<void> {
    const { conversation, message, messages, history, recap, reminder, replyToMessageId } = request;
    const route = this.routes.get(conversation.botId);
    if (!route) throw new Error("No webhook configured for this bot");

    const { payload } = route.webhook;
    const destination = fallbackBotId === undefined ? route : this.routes.get(fallbackBotId);
    if (!destination) throw new Error("No webhook configured for fallback bot");
    const { webhook, applyAuth } = destination;
    const maxRetries = fallbackBotId === undefined ? webhook.maxRetries : 0;
    const fields = [payload.message, payload.context, payload.conversation];
    const attachmentsField = payload.attachments ?? (fields.includes("attachments") ? "_attachments" : "attachments");
    const recapField = [...fields, attachmentsField].includes("recap") ? "_recap" : "recap";
    const messagesField = [...fields, attachmentsField, recapField].includes("messages") ? "_messages" : "messages";
    const { authorName, referencedMessage } = message;
    const metadata = { authorId: message.authorId, authorName, referencedMessage };
    const formatMessage = (entry: AgentDispatchRequest["message"]) => ({
      id: entry.id,
      authorId: entry.authorId,
      authorName: entry.authorName,
      referencedMessage: entry.referencedMessage,
      content: entry.content,
      createdAt: entry.createdAt,
    });
    const batched = messages && messages.length > 1 ? messages : undefined;
    const body = JSON.stringify({
      [payload.message]: payload.messageFormat === "text" ? message.content : formatMessage(message),
      ...(batched ? {
        [messagesField]: batched.map((entry) => ({
          ...formatMessage(entry),
          ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        })),
      } : {}),
      [payload.context]: history,
      [payload.conversation]: {
        ...conversation,
        ...(payload.messageFormat === "text" && (authorName || referencedMessage)
          ? { messageMetadata: { id: message.id, ...metadata } } : {}),
        ...(replyToMessageId === undefined ? {} : { target: { ...conversation.target, replyToMessageId } }),
        ...(reminder ? { reminder } : {}),
      },
      ...(recap?.length ? { [recapField]: recap } : {}),
      ...(message.attachments?.length ? { [attachmentsField]: message.attachments } : {}),
    });
    const idempotencyIds = batched ? batched.map(({ id }) => id) : [message.id];
    const idempotencyKey = createHash("sha256")
      .update(JSON.stringify([conversation.key, ...idempotencyIds]))
      .digest("hex");
    const headers = new Headers({ "content-type": "application/json", "idempotency-key": idempotencyKey });
    applyAuth(headers, body);

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      const signal = AbortSignal.timeout(webhook.timeoutMs);
      try {
        response = await this.send(webhook.url, {
          method: "POST", headers, body, redirect: "error", signal,
        });
      } catch {
        // Fetch errors can include the endpoint and credentials.
        throw new RoutineDeliveryError(signal.aborted ? "timeout" : "network");
      }

      void response.body?.cancel().catch(() => {});
      if (response.ok) return;
      const failure = new RoutineDeliveryError(response.status);
      const retryable = response.status === 429 || (response.status >= 500 && response.status <= 599);
      if (!retryable || attempt >= maxRetries) throw failure;

      const backoff = Math.min(webhook.maxRetryDelayMs, webhook.initialRetryDelayMs * 2 ** attempt);
      const advised = retryAfterMs(response.headers.get("retry-after"), this.clock.now());
      if (advised > webhook.maxRetryDelayMs) throw failure;
      await this.wait(Math.max(backoff, advised));
      request.beforeRetry?.();
    }
  }
}
