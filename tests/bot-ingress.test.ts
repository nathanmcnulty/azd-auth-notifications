import { createRequire } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import azureFunctions from "@azure/functions";
import { ManagedIdentityTeamsBot } from "../src/bot.js";
import { MAX_HTTP_BODY_BYTES } from "../src/http-body.js";
import {
  createTestTeamsApp,
  fixtureAppId,
  fixtureAuthorization,
  fixtureConnectorClaims,
} from "./teams-app-fixture.js";

const { HttpRequest } = azureFunctions;
const tenant = "11111111-1111-4111-8111-111111111111";
const owner = "22222222-2222-4222-8222-222222222222";
interface TestActivity {
  type: string;
  channelId: string;
  channelData: { tenant: { id: string } };
  from: { id: string; name: string; aadObjectId?: string };
  conversation: {
    id: string;
    conversationType: string;
    isGroup?: boolean;
    name: string;
  };
  recipient: { id: string; name: string };
  serviceUrl: string;
}

function fixture(
  realSdk = false,
  verify = async () => fixtureConnectorClaims as Record<string, unknown> | null,
) {
  const calls: string[] = [];
  const repository = {
    async init() {
      calls.push("init");
    },
    async getConversation() {
      calls.push("get");
      return undefined;
    },
    async putConversation() {
      calls.push("put");
    },
    async deleteConversation() {
      calls.push("delete");
    },
  };
  const sdk = realSdk ? undefined : createTestTeamsApp();
  const bot = new ManagedIdentityTeamsBot(
    fixtureAppId,
    tenant,
    repository,
    { error() {} },
    sdk?.app,
    realSdk ? undefined : { validateAccessToken: verify },
  );
  return { bot, calls, sdk };
}

function request(text: string, authorization?: string) {
  return new HttpRequest({
    url: "https://example.invalid/messages",
    method: "POST",
    body: { string: text },
    headers: authorization ? { authorization } : undefined,
  });
}

const activity = (): TestActivity => ({
  type: "installationUpdate",
  channelId: "msteams",
  channelData: { tenant: { id: tenant } },
  from: { id: "fixture-user", name: "fixture", aadObjectId: owner },
  conversation: {
    id: "fixture-conversation",
    conversationType: "personal",
    isGroup: false,
    name: "fixture",
  },
  recipient: { id: "fixture-bot", name: "fixture" },
  serviceUrl: "https://example.invalid",
});

for (const [status, body] of [
  [413, '{"text":"' + "x".repeat(MAX_HTTP_BODY_BYTES) + '"}'],
  [400, "{"],
  [400, "null"],
] as const) {
  test(`rejects ${status} input before SDK or table initialization`, async () => {
    const { bot, calls, sdk } = fixture();
    assert.equal((await bot.handle(request(body))).status, status);
    assert.equal(sdk?.requestCalls, 0);
    assert.equal(sdk?.initializationCalls, 0);
    assert.deepEqual(calls, []);
  });
}

test("the production ingress rejects a request without authorization before storage access", async () => {
  const { bot, calls } = fixture(true);
  const response = await bot.handle(request(JSON.stringify(activity())));
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});

test("the production Teams SDK selects user-assigned managed identity despite an ambient client secret", async (t) => {
  const previous = process.env.CLIENT_SECRET;
  try {
    process.env.CLIENT_SECRET = "fixture-client-secret";
    const { bot } = fixture(true);
    assert.deepEqual(bot["app"].credentials, {
      clientId: fixtureAppId,
      tenantId: tenant,
    });
    const require = createRequire(import.meta.url);
    // The Teams SDK uses the CommonJS MSAL export, distinct from the ESM class.
    const requireFromSdk = createRequire(
      require.resolve("@microsoft/teams.apps"),
    );
    const { ConfidentialClientApplication, ManagedIdentityApplication } =
      requireFromSdk("@azure/msal-node") as typeof import("@azure/msal-node");
    t.mock.method(globalThis, "fetch", async () => {
      assert.fail("unexpected network access");
    });
    const failure = new Error("inert managed identity failure");
    const managed = t.mock.method(
      ManagedIdentityApplication.prototype,
      "acquireToken",
      async () => {
        throw failure;
      },
    );
    const fallback = t.mock.method(
      ConfidentialClientApplication.prototype,
      "acquireTokenByClientCredential",
      async () => {
        assert.fail("unexpected client secret fallback");
      },
    );
    await assert.rejects(
      bot["app"].tokenProvider.getAppToken("https://example.invalid/.default"),
      (error) => error === failure,
    );
    assert.deepEqual(
      managed.mock.calls.map((call) => call.arguments),
      [[{ resource: "https://example.invalid" }]],
    );
    assert.equal(fallback.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.CLIENT_SECRET;
    else process.env.CLIENT_SECRET = previous;
  }
});

test("the production ingress requires authorization despite SDK environment opt-out", async () => {
  const previous = process.env.DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS;
  process.env.DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS = "true";
  try {
    const { bot, calls } = fixture(true);
    const response = await bot.handle(request(JSON.stringify(activity())));
    assert.equal(response.status, 401);
    assert.deepEqual(calls, []);
  } finally {
    if (previous === undefined)
      delete process.env.DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS;
    else process.env.DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS = previous;
  }
});

for (const [scenario, claims] of [
  ["unverified", null],
  [
    "Entra issuer",
    {
      ...fixtureConnectorClaims,
      iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
    },
  ],
  ["wrong audience", { ...fixtureConnectorClaims, aud: owner }],
  [
    "alternate audience",
    { ...fixtureConnectorClaims, aud: `api://${fixtureAppId}` },
  ],
  ["missing expiry", { ...fixtureConnectorClaims, exp: undefined }],
  ["missing signed URL", { ...fixtureConnectorClaims, serviceurl: undefined }],
  [
    "different signed URL",
    { ...fixtureConnectorClaims, serviceurl: "https://other.invalid" },
  ],
  [
    "different signed path case",
    {
      ...fixtureConnectorClaims,
      serviceurl: "https://example.invalid/Connector",
    },
  ],
] as const) {
  test(`blocks ${scenario} before SDK dispatch or Table I/O`, async () => {
    const { bot, calls, sdk } = fixture(false, async () => claims);
    for (const action of ["add", "remove"]) {
      const body = { ...activity(), action };
      if (scenario === "different signed path case")
        body.serviceUrl += "/connector";
      assert.equal(
        (await bot.handle(request(JSON.stringify(body), fixtureAuthorization)))
          .status,
        401,
      );
    }
    assert.equal(sdk?.initializationCalls, 0);
    assert.equal(sdk?.requestCalls, 0);
    assert.deepEqual(calls, []);
  });
}

test("a bound classic callback permits the SDK trailing slash convention", async () => {
  const { bot, calls } = fixture();
  const body = { ...activity(), serviceUrl: "https://example.invalid/" };
  assert.equal(
    (await bot.handle(request(JSON.stringify(body), fixtureAuthorization)))
      .status,
    200,
  );
  assert.deepEqual(calls, ["init", "put"]);
});

test("rejects Agentic Identity routing on a connector callback", async () => {
  const { bot, calls, sdk } = fixture();
  const body = activity();
  const requestBody = {
    ...body,
    recipient: { ...body.recipient, agenticAppBlueprintId: owner },
  };
  assert.equal(
    (
      await bot.handle(
        request(JSON.stringify(requestBody), fixtureAuthorization),
      )
    ).status,
    401,
  );
  assert.equal(sdk?.requestCalls, 0);
  assert.deepEqual(calls, []);
});

test("a verifier error fails closed", async () => {
  const { bot, calls, sdk } = fixture(false, async () => {
    throw new Error("offline verification failure");
  });
  assert.equal(
    (
      await bot.handle(
        request(JSON.stringify(activity()), fixtureAuthorization),
      )
    ).status,
    401,
  );
  assert.equal(sdk?.requestCalls, 0);
  assert.deepEqual(calls, []);
});
