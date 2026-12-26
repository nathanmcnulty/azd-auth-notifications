import assert from "node:assert/strict";
import test from "node:test";
import functions, { type HttpHandler } from "@azure/functions";
import type { Job } from "../src/engine.js";
import { AzureState } from "../src/state.js";
import { Graph } from "../src/graph.js";
import { normalizeAudit } from "../src/core.js";

const { app, HttpRequest, InvocationContext } = functions;
const tenant = "11111111-1111-4111-8111-111111111111";
function jwt(tid: string) {
  return `header.${Buffer.from(JSON.stringify({ tid })).toString("base64url")}.signature`;
}

test("a Graph token from another tenant is rejected before a request is sent", async () => {
  let requests = 0;
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt("22222222-2222-4222-8222-222222222222") };
      },
    },
    async () => {
      requests++;
      return new Response("{}");
    },
  );
  await assert.rejects(
    graph.recipient("33333333-3333-4333-8333-333333333333"),
    /GraphTenantMismatch/,
  );
  assert.equal(requests, 0);
});

test("a foreign pagination link is rejected without sending it a bearer token", async () => {
  const urls: string[] = [];
  const authorizations: string[] = [];
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async (input, init) => {
      urls.push(String(input));
      authorizations.push(
        String((init?.headers as Record<string, string>).Authorization),
      );
      return new Response(
        JSON.stringify({
          value: [],
          "@odata.nextLink": "https://evil.example/v1.0/auditLogs",
        }),
        { status: 200 },
      );
    },
  );
  const pages = graph.audits(
    "2026-09-13T00:00:00.000Z",
    "2026-09-13T00:05:00.000Z",
  );
  await pages.next();
  await assert.rejects(pages.next(), /GraphUrlRejected/);
  assert.equal(urls.length, 1);
  assert.equal(new URL(urls[0]).origin, "https://graph.microsoft.com");
  assert.equal(authorizations.length, 1);
});

test("Graph reads honor Retry-After on 429 before succeeding", async () => {
  let requests = 0;
  const delays: number[] = [];
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async (_input, init) => {
      assert.equal(init?.method, "GET");
      requests++;
      return requests === 1
        ? new Response("throttled", {
            status: 429,
            headers: { "Retry-After": "2" },
          })
        : new Response("{}", { status: 200 });
    },
    async (ms) => {
      delays.push(ms);
    },
  );
  await graph.request("auditLogs/directoryAudits");
  assert.equal(requests, 2);
  assert.deepEqual(delays, [2000]);
});

test("Graph reads cap an HTTP-date Retry-After without sleeping in tests", async () => {
  const fixedNow = Date.parse("2026-10-03T00:00:00Z");
  const retryAfter = new Date(fixedNow + 45_000).toUTCString();
  let requests = 0;
  const delays: number[] = [];
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () => {
      requests++;
      return requests === 1
        ? new Response("unavailable", {
            status: 503,
            headers: { "Retry-After": retryAfter },
          })
        : new Response("{}", { status: 200 });
    },
    async (ms) => {
      delays.push(ms);
    },
    () => fixedNow,
  );
  await graph.request("auditLogs/directoryAudits");
  assert.equal(requests, 2);
  assert.deepEqual(delays, [30_000]);
});

test("Graph reads stop after bounded transient server retries", async () => {
  let requests = 0;
  const delays: number[] = [];
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () => {
      requests++;
      return new Response("unavailable", { status: 503 });
    },
    async (ms) => {
      delays.push(ms);
    },
  );
  await assert.rejects(
    graph.request("auditLogs/directoryAudits"),
    /GraphHttp503/,
  );
  assert.equal(requests, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("Graph sends and transport exceptions are never retried automatically", async () => {
  for (const status of [429, 503]) {
    let requests = 0;
    const graph = new Graph(
      tenant,
      {
        async getToken() {
          return { token: jwt(tenant) };
        },
      },
      async (_input, init) => {
        assert.equal(init?.method, "POST");
        requests++;
        return new Response("unknown outcome", { status });
      },
      async () => {
        throw Error("UnexpectedRetry");
      },
    );
    await assert.rejects(
      graph.email(
        "33333333-3333-4333-8333-333333333333",
        "recipient@example.invalid",
        "subject",
        "body",
      ),
      new RegExp(`GraphHttp${status}`),
    );
    assert.equal(requests, 1);
  }
  let requests = 0;
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () => {
      requests++;
      throw Error("TransportOutcomeUnknown");
    },
    async () => {
      throw Error("UnexpectedRetry");
    },
  );
  await assert.rejects(
    graph.request("auditLogs/directoryAudits"),
    /TransportOutcomeUnknown/,
  );
  assert.equal(requests, 1);
});

function canonicalPasskey(overrides: Record<string, unknown> = {}) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    result: "success",
    activityDateTime: "2026-09-13T00:00:00.000Z",
    activityDisplayName: "Add Passkey (device-bound)",
    targetResources: [
      { id: null, type: "User", userPrincipalName: "user@contoso.example" },
    ],
    initiatedBy: { user: { id: "33333333-3333-4333-8333-333333333333" } },
    ...overrides,
  };
}

test("resolves a canonical missing-ID passkey target by its verified UPN", async () => {
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async (input) => {
      assert.match(String(input), /users\/user%40contoso\.example/);
      return new Response(
        JSON.stringify({
          id: "22222222-2222-4222-8222-222222222222",
          userPrincipalName: "USER@CONTOSO.EXAMPLE",
        }),
      );
    },
  );
  const raw = canonicalPasskey();
  const resolved = await graph.resolveAudit(raw);
  assert.notEqual(resolved, raw);
  assert.equal(
    normalizeAudit(resolved)?.userId,
    "22222222-2222-4222-8222-222222222222",
  );
});

test("does not use an actor ID when UPN resolution is mismatched", async () => {
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () =>
      new Response(
        JSON.stringify({
          id: "33333333-3333-4333-8333-333333333333",
          userPrincipalName: "other@contoso.example",
        }),
      ),
  );
  const raw = canonicalPasskey();
  assert.equal(await graph.resolveAudit(raw), raw);
  assert.equal(normalizeAudit(raw), undefined);
});

test("treats a missing UPN lookup as an unsupported audit without actor fallback", async () => {
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () => new Response("not found", { status: 404 }),
  );
  const raw = canonicalPasskey();
  assert.equal(await graph.resolveAudit(raw), raw);
  assert.equal(normalizeAudit(raw), undefined);
});

test("does not resolve malformed or multi-target audits", async () => {
  let requests = 0;
  const graph = new Graph(
    tenant,
    {
      async getToken() {
        return { token: jwt(tenant) };
      },
    },
    async () => {
      requests++;
      return new Response("{}");
    },
  );
  const multiTarget = canonicalPasskey({
    targetResources: [
      { id: null, type: "User", userPrincipalName: "user@contoso.example" },
      { id: null, type: "User", userPrincipalName: "other@contoso.example" },
    ],
  });
  const malformed = canonicalPasskey({
    targetResources: [{ id: null, type: "User", userPrincipalName: "" }],
  });
  assert.equal(await graph.resolveAudit(multiTarget), multiTarget);
  assert.equal(await graph.resolveAudit(malformed), malformed);
  assert.equal(requests, 0);
});

test("an omitted synthetic pilot route fails the request without a resend", async (t) => {
  const admin = "22222222-2222-4222-8222-222222222222";
  t.mock.method(app, "timer", () => {});
  let handler: HttpHandler | undefined;
  let healthHandler: HttpHandler | undefined;
  t.mock.method(
    app,
    "http",
    (name: string, options: { handler: HttpHandler }) => {
      if (name === "testDelivery") handler = options.handler;
      if (name === "health") healthHandler = options.handler;
    },
  );
  t.mock.property(process, "env", {
    AZURE_TENANT_ID: tenant,
    STORAGE_ACCOUNT_NAME: "synthetic",
    PILOT_USER_IDS: tenant,
    USER_CHANNELS: "email",
    ADMIN_CHANNELS: "email",
    ADMIN_USER_IDS: admin,
    EMAIL_SENDER_USER_ID: tenant,
  });

  const jobs: Job[] = [];
  const finished: string[] = [];
  const recipients: string[] = [];
  const providerCalls: string[] = [];
  t.mock.method(AzureState.prototype, "init", async () => {});
  t.mock.method(AzureState.prototype, "add", async (job: Job) => {
    jobs.push(job);
    return true;
  });
  const pending = t.mock.method(
    AzureState.prototype,
    "pending",
    async function* () {
      yield* jobs.filter((job) => job.recipientId !== admin);
    },
  );
  t.mock.method(AzureState.prototype, "claim", async () => true);
  t.mock.method(
    AzureState.prototype,
    "finish",
    async (job: Job, status: string) => {
      assert.equal(status, "accepted");
      finished.push(job.key);
    },
  );
  t.mock.method(Graph.prototype, "recipient", async (id: string) => {
    recipients.push(id);
    return "pilot@example.invalid";
  });
  t.mock.method(
    Graph.prototype,
    "email",
    async (_sender: string, recipient: string) => {
      providerCalls.push(recipient);
    },
  );

  await import("../src/index.js");
  assert.ok(healthHandler);
  const health = await healthHandler(
    new HttpRequest({
      method: "GET",
      url: "https://synthetic.example.invalid/api/health",
    }),
    new InvocationContext(),
  );
  assert.ok("jsonBody" in health);
  assert.deepEqual(health.jsonBody, {
    status: "ready",
    collectionEnabled: false,
    testDeliveryRouteAccounting: "v1",
    adminProof: "v1",
    version: "0.1.0",
  });
  assert.ok(handler);
  const response = await handler(
    new HttpRequest({
      method: "POST",
      url: "https://synthetic.example.invalid/api/test-delivery",
      body: { string: JSON.stringify({ userId: tenant }) },
    }),
    new InvocationContext(),
  );
  assert.equal(response.status, 409);
  assert.ok("jsonBody" in response);
  assert.deepEqual(
    jobs.map((job) => job.recipientId),
    [tenant, admin],
  );
  assert.deepEqual(response.jsonBody, {
    code: "TestDeliveryIncomplete",
    registrationId: jobs[0].registration.id,
    plannedCount: 2,
    observedCount: 1,
  });
  assert.equal(pending.mock.callCount(), 1);
  assert.deepEqual(recipients, [tenant]);
  assert.deepEqual(providerCalls, ["pilot@example.invalid"]);
  assert.deepEqual(finished, [jobs[0].key]);
});
