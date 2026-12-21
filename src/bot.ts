import type { HttpRequest, HttpResponseInit } from "@azure/functions";
import { readBoundedJsonObject } from "./http-body.js";
import {
  CloudAdapter,
  ConfigurationBotFrameworkAuthentication,
  TurnContext,
  type ConversationReference,
} from "botbuilder";
interface ConversationRepository {
  init(): Promise<void>;
  getConversation(id: string): Promise<unknown>;
  putConversation(id: string, reference: unknown): Promise<void>;
  deleteConversation(id: string, conversationId: string): Promise<void>;
}
interface Logger {
  error(message: string, properties?: unknown): void;
}
class PermanentDeliveryError extends Error {}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9._-]{0,64}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safeCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE.test(value)
    ? value
    : undefined;
}

function safeStatus(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

function errorType(error: unknown): string {
  return safeCode(record(error)?.name) ?? "UnknownError";
}

export function classifyBotError(error: unknown): string {
  const source = record(error);
  const bodyError = record(record(source?.body)?.error);
  const code = safeCode(source?.code) ?? safeCode(bodyError?.code);
  const status = safeStatus(source?.statusCode) ?? safeStatus(source?.status);
  if (status !== undefined && code !== undefined)
    return `TeamsHttp${status}_${code}`;
  if (status !== undefined) return `TeamsHttp${status}`;
  if (code !== undefined) return `Teams${code}`;
  const name = safeCode(source?.name);
  return name ? `Teams${name}` : "TeamsBotTurnFailure";
}

function normalizedUuid(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value)
    ? value.toLowerCase()
    : undefined;
}
function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

interface WebResponseCapture {
  statusCode: number;
  headers: Record<string, string>;
  body?: unknown;
  socket: unknown;
  header(name: string, value: unknown): void;
  setHeader(name: string, value: string): void;
  status(code: number): WebResponseCapture;
  send(body?: unknown): void;
  end(body?: unknown): void;
}

export class ManagedIdentityTeamsBot {
  private readonly adapter: CloudAdapter;
  private readonly appId: string;
  private readonly tenantId: string;

  constructor(
    appId: string,
    tenantId: string,
    private readonly conversations: ConversationRepository,
    private readonly logger: Logger,
  ) {
    this.appId =
      normalizedUuid(appId) ??
      (() => {
        throw Error("TeamsBotAppIdInvalid");
      })();
    this.tenantId =
      normalizedUuid(tenantId) ??
      (() => {
        throw Error("TeamsBotTenantIdInvalid");
      })();
    const authentication = new ConfigurationBotFrameworkAuthentication({
      MicrosoftAppType: "UserAssignedMSI",
      MicrosoftAppId: appId,
      MicrosoftAppPassword: "",
      MicrosoftAppTenantId: tenantId,
    });
    this.adapter = new CloudAdapter(authentication);
    this.adapter.onTurnError = async (_context, error) => {
      const code = classifyBotError(error);
      this.logger.error("Teams bot turn failed", {
        code,
        type: errorType(error),
      });
      throw new Error(code);
    };
  }

  async sendToEntraUser(ownerObjectId: string, card: unknown): Promise<void> {
    const owner = normalizedUuid(ownerObjectId);
    if (!owner)
      throw new PermanentDeliveryError("TeamsConversationUnavailable");
    const reference = (await this.conversations.getConversation(owner)) as
      Partial<ConversationReference> | undefined;
    if (
      !reference ||
      !nonemptyString(reference.serviceUrl) ||
      reference.channelId !== "msteams" ||
      reference.conversation?.conversationType !== "personal" ||
      reference.conversation.isGroup === true ||
      !nonemptyString(reference.conversation.id) ||
      normalizedUuid(reference.conversation.tenantId) !== this.tenantId ||
      normalizedUuid(reference.user?.aadObjectId) !== owner ||
      !nonemptyString(reference.user?.id)
    )
      throw new PermanentDeliveryError("TeamsConversationUnavailable");
    await this.adapter.continueConversationAsync(
      this.appId,
      reference as ConversationReference,
      async (context) => {
        await context.sendActivity({
          attachments: [
            {
              contentType: "application/vnd.microsoft.card.adaptive",
              content: card,
            },
          ],
        });
      },
    );
  }

  async handle(request: HttpRequest): Promise<HttpResponseInit> {
    const parsed = await readBoundedJsonObject(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;
    const response: WebResponseCapture = {
      statusCode: 200,
      headers: {},
      socket: undefined,
      header(name, value) {
        this.headers[name] = String(value);
      },
      setHeader(name, value) {
        this.headers[name] = value;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(value) {
        this.body = value;
      },
      end(value) {
        this.body = value;
      },
    };
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const webRequest = { method: request.method, headers, body };
    await this.adapter.process(webRequest, response, async (context) => {
      const activityTenantId = normalizedUuid(
        context.activity.channelData?.tenant?.id,
      );
      if (
        context.activity.channelId !== "msteams" ||
        activityTenantId !== this.tenantId ||
        context.activity.conversation?.conversationType !== "personal" ||
        context.activity.conversation.isGroup === true ||
        (context.activity.conversation.tenantId !== undefined &&
          normalizedUuid(context.activity.conversation.tenantId) !==
            this.tenantId)
      )
        return;
      const ownerObjectId = normalizedUuid(context.activity.from?.aadObjectId);
      if (ownerObjectId && nonemptyString(context.activity.conversation.id)) {
        const installationAction = (context.activity as { action?: string })
          .action;
        if (
          context.activity.type === "installationUpdate" &&
          installationAction === "remove"
        ) {
          await this.conversations.init();
          await this.conversations.deleteConversation(ownerObjectId, context.activity.conversation.id);
        } else {
          if (
            !nonemptyString(context.activity.from?.id) ||
            !nonemptyString(context.activity.serviceUrl)
          )
            return;
          const reference = TurnContext.getConversationReference(
            context.activity,
          );
          await this.conversations.init();
          await this.conversations.putConversation(ownerObjectId, {
            ...reference,
            user: { ...reference.user!, aadObjectId: ownerObjectId },
            conversation: {
              ...reference.conversation!,
              tenantId: this.tenantId,
            },
          });
        }
      }
    });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: typeof response.body === "string" ? response.body : undefined,
      jsonBody: typeof response.body === "object" ? response.body : undefined,
    };
  }
}
