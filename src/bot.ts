import type { HttpRequest, HttpResponseInit } from "@azure/functions";
import {
  App,
  type AppOptions,
  type IActivityContext,
  type IPlugin,
} from "@microsoft/teams.apps";
// The pinned SDK exposes its JWT verifier through the middleware entry point.
import { JwtValidator } from "@microsoft/teams.apps/dist/middleware/index.js";
import { PUBLIC } from "@microsoft/teams.api";
import type {
  Activity,
  ConversationReference,
  IMessageActivityInput,
} from "@microsoft/teams.api";
import { readBoundedJsonObject } from "./http-body.js";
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
  const response = record(source?.response);
  const responseError = record(record(response?.data)?.error);
  const code =
    safeCode(responseError?.code) ??
    safeCode(source?.code) ??
    safeCode(bodyError?.code);
  const status =
    safeStatus(response?.status) ??
    safeStatus(source?.statusCode) ??
    safeStatus(source?.status);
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

function isServiceUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^https:\/\/[^/]/i.test(value) ||
    /[\s\\?#]/.test(value)
  )
    return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password;
}

export class ManagedIdentityTeamsBot {
  private readonly app: App;
  private readonly appId: string;
  private readonly tenantId: string;
  private readonly connectorVerifier: Pick<JwtValidator, "validateAccessToken">;
  private initialization?: Promise<void>;

  constructor(
    appId: string,
    tenantId: string,
    private readonly conversations: ConversationRepository,
    private readonly logger: Logger,
    app?: App,
    connectorVerifier?: Pick<JwtValidator, "validateAccessToken">,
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
    const sdkLogger = createSafeTeamsLogger(this.logger);
    this.connectorVerifier =
      connectorVerifier ??
      new JwtValidator(
        {
          clientId: this.appId,
          validateIssuer: { allowedIssuer: PUBLIC.tokenIssuer },
          jwksUriOptions: {
            type: "uri",
            uri: PUBLIC.openIdMetadataUrl.replace(
              /\/openidconfiguration$/,
              "/keys",
            ),
          },
        },
        sdkLogger,
      );
    this.app =
      app ??
      new App({
        clientId: this.appId,
        tenantId: this.tenantId,
        // Suppress the SDK's ambient CLIENT_SECRET fallback so it uses managed identity.
        clientSecret: "",
        managedIdentityClientId: this.appId,
        messagingEndpoint: "/api/messages",
        dangerouslyAllowUnauthenticatedRequests: false,
        logger: sdkLogger,
      });
    this.app.on("activity", async (context) => {
      await this.captureConversation(context);
    });
    this.app.event("error", ({ error }) => {
      const code = classifyBotError(error);
      this.logger.error("Teams bot turn failed", {
        code,
        type: errorType(error),
      });
    });
  }

  async sendToEntraUser(
    ownerObjectId: string,
    card: unknown,
    privateProof = false,
  ): Promise<void> {
    const owner = normalizedUuid(ownerObjectId);
    if (!owner)
      throw new PermanentDeliveryError("TeamsConversationUnavailable");
    const reference = record(
      await this.conversations.getConversation(owner),
    ) as Partial<ConversationReference> | undefined;
    if (
      !reference ||
      !isServiceUrl(reference.serviceUrl) ||
      reference.channelId !== "msteams" ||
      reference.conversation?.conversationType !== "personal" ||
      reference.conversation.isGroup === true ||
      !nonemptyString(reference.conversation.id) ||
      normalizedUuid(reference.conversation.tenantId) !== this.tenantId ||
      normalizedUuid(reference.user?.aadObjectId) !== owner ||
      !nonemptyString(reference.user?.id) ||
      !nonemptyString(reference.bot?.id)
    )
      throw new PermanentDeliveryError("TeamsConversationUnavailable");
    await this.initialize();
    try {
      const client = this.app.api.fromServiceUrl({
        serviceUrl: reference.serviceUrl,
      });
      const message: IMessageActivityInput &
        Pick<Activity, "from" | "conversation"> = {
        type: "message",
        from: { id: reference.bot.id, role: "bot" },
        conversation: {
          id: reference.conversation.id,
          conversationType: "personal",
          isGroup: false,
          tenantId: this.tenantId,
        },
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: card,
          },
        ],
      };
      await client.conversations.createActivity(
        reference.conversation.id,
        message,
      );
    } catch (error) {
      // A connector may echo the marker in an otherwise well-formed error code.
      if (privateProof) throw Error("DeliveryOutcomeUnknown");
      const code = classifyBotError(error);
      this.logger.error("Teams bot send failed", {
        code,
        type: errorType(error),
      });
      throw new Error(code);
    }
  }

  async handle(request: HttpRequest): Promise<HttpResponseInit> {
    const parsed = await readBoundedJsonObject(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;
    const bearer = /^Bearer +([^\s,]+)$/i.exec(
      request.headers.get("authorization") ?? "",
    );
    const serviceUrl = body.serviceUrl;
    const unauthorized = { status: 401, jsonBody: { error: "Unauthorized" } };
    if (!bearer || !isServiceUrl(serviceUrl)) return unauthorized;

    const claims = await this.connectorVerifier
      .validateAccessToken(bearer[1], {
        validateServiceUrl: { expectedServiceUrl: serviceUrl },
      })
      .catch(() => null);
    if (
      claims?.iss !== PUBLIC.tokenIssuer ||
      claims.aud !== this.appId ||
      !Number.isFinite(claims.exp) ||
      !isServiceUrl(claims.serviceurl) ||
      // Keep the signed path case-sensitive. The SDK ignores a trailing slash.
      claims.serviceurl.replace(/\/$/, "") !== serviceUrl.replace(/\/$/, "") ||
      record(body.recipient)?.agenticAppBlueprintId !== undefined
    )
      return unauthorized;

    await this.initialize();
    try {
      // This host has already authenticated the classic connector request.
      const server = this.app.server;
      if (!server.onRequest) throw new Error("TeamsActivityHandlerUnavailable");
      const response = await server.onRequest({
        body,
        token: {
          appId: this.appId,
          from: "azure",
          fromId: typeof claims.sub === "string" ? claims.sub : "",
          serviceUrl,
          isExpired: () => false,
        },
      });
      return { status: response.status || 200, jsonBody: response.body };
    } catch {
      this.logger.error("Teams SDK operation failed", {
        code: "TeamsSdkFailure",
      });
      return { status: 500, jsonBody: { error: "Internal server error" } };
    }
  }

  private async initialize(): Promise<void> {
    this.initialization ??= this.app.initialize();
    await this.initialization;
  }

  private async captureConversation(
    context: IActivityContext<Activity>,
  ): Promise<void> {
    const activity = record(context.activity);
    const channelData = record(activity?.channelData);
    const activityTenant = record(channelData?.tenant);
    const conversation = record(activity?.conversation);
    const from = record(activity?.from);
    if (
      activity?.channelId !== "msteams" ||
      normalizedUuid(activityTenant?.id) !== this.tenantId ||
      conversation?.conversationType !== "personal" ||
      conversation.isGroup === true ||
      (conversation.tenantId !== undefined &&
        normalizedUuid(conversation.tenantId) !== this.tenantId)
    )
      return;

    const ownerObjectId = normalizedUuid(from?.aadObjectId);
    if (!ownerObjectId || !nonemptyString(conversation.id)) return;
    if (
      activity.type === "installationUpdate" &&
      activity.action === "remove"
    ) {
      await this.conversations.init();
      await this.conversations.deleteConversation(
        ownerObjectId,
        conversation.id,
      );
      return;
    }
    const recipient = record(activity.recipient);
    if (
      !nonemptyString(from?.id) ||
      !nonemptyString(recipient?.id) ||
      !isServiceUrl(activity.serviceUrl)
    )
      return;

    const reference = record(context.ref) ?? {};
    const referenceConversation = record(reference.conversation) ?? {};
    const referenceUser = record(reference.user) ?? {};
    await this.conversations.init();
    await this.conversations.putConversation(ownerObjectId, {
      ...reference,
      channelId: "msteams",
      serviceUrl: activity.serviceUrl,
      user: { ...referenceUser, id: from.id, aadObjectId: ownerObjectId },
      bot: { id: recipient.id, role: "bot" },
      conversation: {
        ...referenceConversation,
        id: conversation.id,
        isGroup: false,
        conversationType: "personal",
        tenantId: this.tenantId,
      },
    });
  }
}

function createSafeTeamsLogger(
  target: Logger,
): NonNullable<AppOptions<IPlugin>["logger"]> {
  const create = (): NonNullable<AppOptions<IPlugin>["logger"]> => ({
    error() {
      target.error("Teams SDK operation failed", { code: "TeamsSdkFailure" });
    },
    warn() {},
    info() {},
    debug() {},
    trace() {},
    log(level) {
      if (level === "error")
        target.error("Teams SDK operation failed", {
          code: "TeamsSdkFailure",
        });
    },
    child() {
      return create();
    },
  });
  return create();
}
