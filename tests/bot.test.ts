import assert from "node:assert/strict";
import test from "node:test";
import { HttpRequest } from "@azure/functions";
import { App } from "@microsoft/teams.apps";
import { classifyBotError, ManagedIdentityTeamsBot } from "../src/bot.js";

test("classifies a safe HTTP status and provider error code", () => {
  assert.equal(
    classifyBotError({
      statusCode: 403,
      body: { error: { code: "BotNotInConversationRoster" } },
    }),
    "TeamsHttp403_BotNotInConversationRoster",
  );
});

test("uses a safe direct provider code when no HTTP status is available", () => {
  assert.equal(
    classifyBotError({ code: "ConversationNotFound" }),
    "TeamsConversationNotFound",
  );
});

test("uses the alternate HTTP status field when it is present", () => {
  assert.equal(
    classifyBotError({ status: 429, code: "Throttled" }),
    "TeamsHttp429_Throttled",
  );
});

test("does not expose a malicious error message or response body", () => {
  assert.equal(
    classifyBotError({
      message: "Bearer token https://example.invalid/secret",
      body: { error: { code: "https://example.invalid/secret" } },
    }),
    "TeamsBotTurnFailure",
  );
});

test("uses a bounded safe error name and falls back for missing objects", () => {
  assert.equal(classifyBotError({ name: "NetworkError" }), "TeamsNetworkError");
  assert.equal(classifyBotError(undefined), "TeamsBotTurnFailure");
});

const appId = "10000000-0000-4000-8000-000000000001";
const tenantId = "20000000-0000-4000-8000-000000000002";
const owner = "abcdef00-0000-4000-8000-000000000003";
const activity = {
  id: "activity",
  type: "installationUpdate",
  action: "add",
  channelId: "msteams",
  channelData: { tenant: { id: tenantId } },
  serviceUrl: "https://smba.example.invalid/teams/",
  from: { id: "teams-user", aadObjectId: owner.toUpperCase() },
  recipient: { id: "teams-bot" },
  conversation: { id: "personal-chat", conversationType: "personal" },
};

function request(body: unknown) {
  return new HttpRequest({
    url: "https://function.example.invalid/api/messages",
    method: "POST",
    body: { string: JSON.stringify(body) },
  });
}

function fixture(app?: App) {
  const references = new Map<string, unknown>();
  const errors: unknown[] = [];
  const bot = new ManagedIdentityTeamsBot(
    appId,
    tenantId,
    {
      getConversation: async (id) => references.get(id),
      putConversation: async (id, reference) => {
        references.set(id, reference);
      },
      deleteConversation: async (id) => {
        references.delete(id);
      },
    },
    {
      error: (_message, properties) => {
        errors.push(properties);
      },
    },
    app,
  );
  return { bot, references, errors };
}

test("the production SDK rejects unauthenticated traffic before storing a reference", async () => {
  const { bot, references } = fixture();
  const response = await bot.handle(request(activity));
  assert.equal(response.status, 401);
  assert.deepEqual(response.jsonBody, {
    error: "Missing authorization header",
  });
  assert.equal((await bot.handle(request([]))).status, 400);
  assert.equal(references.size, 0);
});

test("the SDK dispatches personal installation updates and rejects unrelated conversations", async () => {
  // Trust synthetic activities only in this fixture. The production app requires a JWT.
  const app = new App({
    dangerouslyAllowUnauthenticatedRequests: true,
  });
  const { bot, references } = fixture(app);
  for (const invalid of [
    { ...activity, channelId: "webchat" },
    { ...activity, channelData: { tenant: { id: appId } } },
    { ...activity, conversation: { ...activity.conversation, isGroup: true } },
    {
      ...activity,
      conversation: { ...activity.conversation, tenantId: appId },
    },
  ]) {
    assert.equal((await bot.handle(request(invalid))).status, 200);
    assert.equal(references.size, 0);
  }
  assert.equal((await bot.handle(request(activity))).status, 200);
  assert.deepEqual(references.get(owner), {
    channelId: "msteams",
    serviceUrl: activity.serviceUrl,
    bot: { id: "teams-bot", role: "bot" },
    user: { id: "teams-user", aadObjectId: owner },
    conversation: { ...activity.conversation, isGroup: false, tenantId },
  });
  assert.equal(
    (await bot.handle(request({ ...activity, action: "remove" }))).status,
    200,
  );
  assert.equal(references.size, 0);
});

test("sends an adaptive card through the SDK and redacts connector failures", async (t) => {
  const app = new App();
  const { bot, references, errors } = fixture(app);
  const api = app.api.fromServiceUrl({ serviceUrl: activity.serviceUrl });
  const selectService = t.mock.method(app.api, "fromServiceUrl", () => api);
  const send = t.mock.method(api.conversations, "createActivity", async () => ({
    id: "sent",
  }));
  const legacyReference = {
    channelId: "msteams",
    serviceUrl: activity.serviceUrl,
    bot: activity.recipient,
    user: activity.from,
    conversation: activity.conversation,
  };
  references.set(owner, {
    ...legacyReference,
    user: { ...activity.from, aadObjectId: appId },
  });
  await assert.rejects(
    bot.sendToEntraUser(owner, {}),
    /TeamsConversationUnavailable/,
  );
  assert.equal(selectService.mock.callCount(), 0);

  references.set(owner, legacyReference);
  const card = { type: "AdaptiveCard" };
  await bot.sendToEntraUser(owner.toUpperCase(), card);
  assert.deepEqual(selectService.mock.calls[0].arguments, [
    { serviceUrl: activity.serviceUrl },
  ]);
  assert.deepEqual(send.mock.calls[0].arguments, [
    "personal-chat",
    {
      type: "message",
      from: { id: "teams-bot", role: "bot" },
      recipient: { id: "teams-user", role: "user" },
      channelId: "msteams",
      conversation: { ...activity.conversation, isGroup: false, tenantId },
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: card,
        },
      ],
    },
  ]);

  send.mock.mockImplementationOnce(async () => {
    throw {
      name: "AxiosError",
      code: "ERR_BAD_REQUEST",
      response: {
        status: 403,
        data: {
          error: { code: "BotNotInConversationRoster", message: "private" },
        },
      },
    };
  });
  await assert.rejects(bot.sendToEntraUser(owner, card), {
    message: "TeamsHttp403_BotNotInConversationRoster",
  });
  assert.deepEqual(errors, [
    { code: "TeamsHttp403_BotNotInConversationRoster", type: "AxiosError" },
  ]);
});
