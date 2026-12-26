import assert from "node:assert/strict";
import test from "node:test";
import azureFunctions from "@azure/functions";
import { App } from "@microsoft/teams.apps";
import { ManagedIdentityTeamsBot } from "../src/bot.js";
import {
  createTestTeamsApp,
  fixtureAppId,
  fixtureAuthorization,
  fixtureConnectorClaims,
} from "./teams-app-fixture.js";

const { HttpRequest } = azureFunctions;
const tenant = "11111111-1111-4111-8111-111111111111";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
interface TestActivity {
  type: string;
  action?: string;
  channelId: string;
  channelData: { tenant: { id: string } };
  from: { id: string; name: string; aadObjectId?: string };
  recipient: { id: string; name: string };
  conversation: {
    id: string;
    name: string;
    isGroup?: boolean;
    conversationType: string;
    tenantId?: string;
  };
  serviceUrl: string;
}

function activity(): TestActivity {
  return {
    type: "installationUpdate",
    channelId: "msteams",
    channelData: { tenant: { id: tenant } },
    from: {
      id: "fixture-user",
      name: "fixture",
      aadObjectId: owner.toUpperCase(),
    },
    recipient: { id: "fixture-bot", name: "fixture" },
    conversation: {
      id: "fixture-conversation",
      name: "fixture",
      isGroup: false,
      conversationType: "personal",
    },
    serviceUrl: "https://example.invalid",
  };
}

function reference() {
  return {
    channelId: "msteams",
    serviceUrl: "https://example.invalid",
    conversation: {
      id: "fixture-conversation",
      isGroup: false,
      conversationType: "personal",
      tenantId: tenant,
    },
    user: { id: "fixture-user", aadObjectId: owner },
    bot: { id: "fixture-bot" },
  };
}

function fixture(initial?: unknown) {
  let stored = initial;
  const calls: string[] = [];
  const reads: string[] = [];
  const writtenOwners: string[] = [];
  const removedConversations: string[] = [];
  const repository = {
    async init() {
      calls.push("init");
    },
    async getConversation(id: string) {
      reads.push(id);
      return stored;
    },
    async putConversation(id: string, value: unknown) {
      calls.push("put");
      writtenOwners.push(id);
      stored = value;
    },
    async deleteConversation(id: string, conversationId: string) {
      removedConversations.push(conversationId);
      calls.push("delete");
      writtenOwners.push(id);
    },
  };
  const sdk = createTestTeamsApp();
  const bot = new ManagedIdentityTeamsBot(
    fixtureAppId,
    tenant,
    repository,
    { error() {} },
    sdk.app,
    {
      async validateAccessToken() {
        return fixtureConnectorClaims;
      },
    },
  );
  return {
    bot,
    calls,
    reads,
    writtenOwners,
    removedConversations,
    stored: () => stored,
    sdk,
  };
}

function input(message: TestActivity) {
  return new HttpRequest({
    url: "https://example.invalid/messages",
    method: "POST",
    body: { string: JSON.stringify(message) },
    headers: { authorization: fixtureAuthorization },
  });
}

test("personal installation capture stores a scoped native SDK reference", async () => {
  const f = fixture();
  assert.equal((await f.bot.handle(input(activity()))).status, 200);
  const stored = f.stored() as ReturnType<typeof reference>;
  assert.equal(stored.conversation.tenantId, tenant);
  assert.equal(stored.user.aadObjectId, owner);
  assert.equal(stored.conversation.id, "fixture-conversation");
  assert.deepEqual(f.calls, ["init", "put"]);
  assert.equal(f.sdk.initializationCalls, 1);
});

for (const scope of [
  "foreign-tenant",
  "foreign-channel",
  "group",
  "contradictory-group",
  "missing-owner",
  "malformed-owner",
  "conversation-tenant-mismatch",
  "conversation-tenant-malformed",
  "missing-conversation-id",
  "missing-user-id",
  "missing-bot-id",
  "missing-service-url",
]) {
  test(`authenticated capture rejects ${scope} before storage`, async () => {
    const message = activity();
    if (scope === "foreign-tenant")
      message.channelData = { tenant: { id: foreign } };
    if (scope === "foreign-channel") message.channelId = "directline";
    if (scope === "group") message.conversation.conversationType = "groupChat";
    if (scope === "contradictory-group") message.conversation.isGroup = true;
    if (scope === "missing-owner") delete message.from.aadObjectId;
    if (scope === "malformed-owner") message.from.aadObjectId = "invalid";
    if (scope === "conversation-tenant-mismatch")
      message.conversation.tenantId = foreign;
    if (scope === "conversation-tenant-malformed")
      message.conversation.tenantId = "invalid";
    if (scope === "missing-conversation-id") message.conversation.id = "";
    if (scope === "missing-user-id") message.from.id = "";
    if (scope === "missing-bot-id") message.recipient.id = "";
    if (scope === "missing-service-url") message.serviceUrl = "";
    const f = fixture();
    assert.equal(
      (await f.bot.handle(input(message))).status,
      scope === "missing-service-url" ? 401 : 200,
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.reads, []);
  });
}

for (const valid of [true, false]) {
  test(`personal installation removal requires matching scope: ${valid}`, async () => {
    const message = { ...activity(), action: "remove" };
    if (!valid) message.channelData = { tenant: { id: foreign } };
    const f = fixture();
    await f.bot.handle(input(message));
    assert.deepEqual(f.calls, valid ? ["init", "delete"] : []);
    assert.deepEqual(f.writtenOwners, valid ? [owner] : []);
    assert.deepEqual(
      f.removedConversations,
      valid ? ["fixture-conversation"] : [],
    );
  });
}

test("installation removal without a conversation ID cannot touch storage", async () => {
  const message = { ...activity(), action: "remove" };
  message.conversation.id = "";
  const f = fixture();
  await f.bot.handle(input(message));
  assert.deepEqual(f.calls, []);
});

test("captured reference sends an Adaptive Card to its conversation ID", async () => {
  const f = fixture();
  await f.bot.handle(input(activity()));
  await f.bot.sendToEntraUser(owner.toUpperCase(), {
    type: "AdaptiveCard",
    version: "1.5",
    body: [],
  });
  assert.deepEqual(f.reads, [owner]);
  assert.equal(f.sdk.sent.length, 1);
  assert.equal(f.sdk.sent[0].conversationId, "fixture-conversation");
  assert.equal(f.sdk.sent[0].serviceUrl, "https://example.invalid");
  assert.deepEqual(JSON.parse(JSON.stringify(f.sdk.sent[0].activity)), {
    type: "message",
    from: { id: "fixture-bot", role: "bot" },
    conversation: reference().conversation,
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: { type: "AdaptiveCard", version: "1.5", body: [] },
      },
    ],
  });
});

for (const scope of [
  "missing",
  "legacy-no-tenant",
  "foreign-tenant",
  "foreign-owner",
  "missing-owner",
  "foreign-channel",
  "group",
  "contradictory-group",
  "empty-url",
  "missing-sender",
  "malformed-id",
]) {
  test(`stored ${scope} reference cannot reach provider or change storage`, async () => {
    const stored = reference();
    if (scope === "legacy-no-tenant")
      delete (stored.conversation as Partial<typeof stored.conversation>)
        .tenantId;
    if (scope === "foreign-tenant") stored.conversation.tenantId = foreign;
    if (scope === "foreign-owner") stored.user.aadObjectId = foreign;
    if (scope === "missing-owner")
      delete (stored.user as Partial<typeof stored.user>).aadObjectId;
    if (scope === "foreign-channel") stored.channelId = "directline";
    if (scope === "group") stored.conversation.conversationType = "groupChat";
    if (scope === "contradictory-group") stored.conversation.isGroup = true;
    if (scope === "empty-url") stored.serviceUrl = " ";
    if (scope === "missing-sender") stored.bot.id = "";
    if (scope === "malformed-id")
      (stored.conversation as unknown as { id: unknown }).id = 42;
    const f = fixture(scope === "missing" ? undefined : stored);
    await assert.rejects(f.bot.sendToEntraUser(owner, {}));
    assert.equal(f.sdk.sent.length, 0);
    assert.deepEqual(f.calls, []);
    if (scope !== "missing") assert.equal(f.stored(), stored);
  });
}

test("malformed requested owner is refused before a storage read", async () => {
  const f = fixture(reference());
  await assert.rejects(f.bot.sendToEntraUser("invalid", {}));
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.calls, []);
  assert.equal(f.sdk.sent.length, 0);
});

test("the locked Teams SDK serializes a captured personal sender and conversation", async (t) => {
  const wire: unknown[] = [];
  const serviceUrl = activity().serviceUrl;
  const app = new App({
    clientId: fixtureAppId,
    tenantId: tenant,
    managedIdentityClientId: fixtureAppId,
    clientSecret: "",
    client: {
      interceptors: [
        {
          request({ config }) {
            config.adapter = async (request) => {
              wire.push({
                url: request.url,
                method: request.method,
                authorization: request.headers.get("Authorization"),
                body: JSON.parse(request.data as string),
              });
              return {
                config: request,
                data: { id: "fixture-post" },
                status: 200,
                statusText: "OK",
                headers: {},
              };
            };
            return config;
          },
        },
      ],
    },
  });
  const token = t.mock.method(app.tokenProvider, "getAppToken", async () => ({
    appId: fixtureAppId,
    tenantId: tenant,
    serviceUrl,
    from: "bot",
    fromId: fixtureAppId,
    isExpired: () => false,
    toString: (): string => "fixture-token",
  }));
  let stored: unknown;
  const bot = new ManagedIdentityTeamsBot(
    fixtureAppId,
    tenant,
    {
      async init() {},
      async getConversation(id) {
        assert.equal(id, owner);
        return stored;
      },
      async putConversation(id, reference) {
        assert.equal(id, owner);
        stored = reference;
      },
      async deleteConversation() {
        assert.fail("unexpected removal");
      },
    },
    { error() {} },
    app,
    {
      async validateAccessToken() {
        return fixtureConnectorClaims;
      },
    },
  );
  assert.equal((await bot.handle(input(activity()))).status, 200);
  assert.ok(stored);
  const card = { type: "AdaptiveCard", version: "1.5", body: [] };
  await bot.sendToEntraUser(owner, card);
  assert.equal(token.mock.callCount(), 1);
  assert.deepEqual(wire, [
    {
      url: `${serviceUrl}/v3/conversations/fixture-conversation/activities`,
      method: "post",
      authorization: "Bearer fixture-token",
      body: {
        type: "message",
        from: { id: "fixture-bot", role: "bot" },
        conversation: {
          id: "fixture-conversation",
          conversationType: "personal",
          isGroup: false,
          tenantId: tenant,
        },
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: card,
          },
        ],
      },
    },
  ]);
});
test("proof-mode Teams errors cannot echo a marker through adapter telemetry", async (t) => {
  const sdk = createTestTeamsApp();
  const marker = "AUTH-TEST-44444444-4444-4444-8444-444444444444";
  const logs: unknown[] = [];
  const calls = t.mock.method(sdk.app.api, "fromServiceUrl", () => ({
    conversations: {
      async createActivity() {
        throw { name: marker, code: marker };
      },
    },
  }));
  const bot = new ManagedIdentityTeamsBot(
    fixtureAppId,
    tenant,
    {
      async init() {},
      async getConversation() {
        return reference();
      },
      async putConversation() {
        assert.fail();
      },
      async deleteConversation() {
        assert.fail();
      },
    },
    {
      error(...args) {
        logs.push(args);
      },
    },
    sdk.app,
    {
      async validateAccessToken() {
        return fixtureConnectorClaims;
      },
    },
  );
  await assert.rejects(bot.sendToEntraUser(owner, { marker }, true), {
    message: "DeliveryOutcomeUnknown",
  });
  assert.equal(calls.mock.callCount(), 1);
  assert.deepEqual(logs, []);
});
