import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import functions, { type HttpHandler } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import { Graph } from "../src/graph.js";
import { ManagedIdentityTeamsBot } from "../src/bot.js";
import { AzureState, deliveryRowKey } from "../src/state.js";
import { adminProof } from "../src/admin-proof.js";
import { parseConfig } from "../src/core.js";
import { lookupSending } from "../src/review.js";
import type { Job } from "../src/engine.js";

const { app, HttpRequest, InvocationContext } = functions;
const tenantId = "11111111-1111-4111-8111-111111111111";
const pilotId = "22222222-2222-4222-8222-222222222222";
const recipientId = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const env = {
  AZURE_TENANT_ID: tenantId,
  PILOT_USER_IDS: pilotId,
  STORAGE_ACCOUNT_NAME: "offline",
  ADMIN_USER_IDS: [recipientId, other, pilotId].join(","),
  ADMIN_CHANNELS: "email,teams",
  USER_CHANNELS: "email,teams",
  EMAIL_SENDER_USER_ID: other,
  TEAMS_BOT_APP_ID: other,
  COLLECTION_ENABLED: "false",
  AZURE_ENV_NAME: "private-environment",
};
const route = (channel = "email") => ({
  pilotId,
  tenantId,
  recipientId,
  audience: "admin",
  channel,
  requestId: randomUUID(),
});
function request(input: unknown) {
  return new HttpRequest({
    method: "POST",
    url: "https://fake.invalid/api/test-delivery/admin-proof-v1",
    body: { string: typeof input === "string" ? input : JSON.stringify(input) },
  });
}
test("configuration drift, disabled route and broad pilots stop before any state or transport", async () => {
  let calls = 0;
  const unexpected = async () => {
    calls++;
    throw Error("unexpected");
  };
  for (const changes of [
    { ADMIN_USER_IDS: other },
    { ADMIN_CHANNELS: "teams" },
    { ADMIN_CHANNELS: "", ADMIN_USER_IDS: "" },
    { PILOT_USER_IDS: other },
    { PILOT_USER_IDS: "" },
    { ALL_USERS: "true" },
    { COLLECTION_ENABLED: "true" },
    { AZURE_TENANT_ID: other },
  ]) {
    const result = await adminProof(
      request(route()),
      parseConfig({ ...env, ...changes }),
      { init: unexpected, reserveProof: unexpected, finish: unexpected },
      unexpected,
    );
    assert.ok([400, 403, 409].includes(result.status!));
  }
  assert.equal(calls, 0);
});

test("registered endpoints isolate admin proofs, correlate visible messages and fail closed", async (t) => {
  const endpoints = new Map<
    string,
    { handler: HttpHandler; route: string; authLevel: string }
  >();
  t.mock.property(process, "env", env);
  t.mock.method(app, "timer", () => {});
  t.mock.method(
    app,
    "http",
    (
      name: string,
      options: { handler: HttpHandler; route: string; authLevel: string },
    ) => endpoints.set(name, options),
  );
  let initialized = 0;
  const rows = new Map<string, Record<string, unknown>>();
  let mode = "";
  const sent: { recipient: string; channel: string; content: string }[] = [];
  t.mock.method(AzureState.prototype, "init", async () => {
    initialized++;
  });
  t.mock.method(
    TableClient.prototype,
    "createEntity",
    async (entity: Record<string, unknown>) => {
      const key = String(entity.rowKey);
      if (rows.has(key))
        throw Object.assign(Error("duplicate"), { statusCode: 409 });
      rows.set(key, { ...entity, etag: '"inserted"' });
      if (mode === "lost-create") throw Error("private-storage-error");
      return { etag: mode === "wildcard" ? "*" : '"inserted"' };
    },
  );
  t.mock.method(
    TableClient.prototype,
    "updateEntity",
    async (
      entity: Record<string, unknown>,
      _merge: unknown,
      options: { etag: string },
    ) => {
      const row = rows.get(String(entity.rowKey))!;
      if (mode === "before") throw Error("private-storage-error");
      assert.equal(options.etag, row.etag);
      Object.assign(row, entity, { etag: '"updated"' });
      if (mode === "after") throw Error("private-storage-error");
      return { etag: mode === "missing-ack" ? undefined : '"updated"' };
    },
  );
  t.mock.method(Graph.prototype, "recipient", async (id: string) => id);
  t.mock.method(
    Graph.prototype,
    "email",
    async (
      _sender: string,
      recipient: string,
      subject: string,
      html: string,
    ) => {
      sent.push({ recipient, channel: "email", content: subject + html });
      if (mode === "transport") throw Error("private-provider-error");
    },
  );
  t.mock.method(
    ManagedIdentityTeamsBot.prototype,
    "sendToEntraUser",
    async (recipient: string, card: unknown) => {
      sent.push({ recipient, channel: "teams", content: JSON.stringify(card) });
    },
  );
  await import("../src/index.js");
  const endpoint = endpoints.get("adminProofV1")!;
  assert.equal(endpoint.authLevel, "function");
  assert.equal(endpoint.route, "test-delivery/admin-proof-v1");
  async function post(input: unknown, name = "adminProofV1") {
    const response = await endpoints
      .get(name)!
      .handler(request(input), new InvocationContext());
    assert.ok("jsonBody" in response);
    return {
      status: response.status,
      body: response.jsonBody as Record<string, unknown>,
    };
  }
  const valid = route();
  const raw = JSON.stringify(valid);
  for (const bad of [
    { ...valid, recipientId: pilotId },
    { ...valid, recipientId: tenantId },
    { ...valid, recipientId: [recipientId] },
    { ...valid, channel: "both" },
    { ...valid, audience: "user" },
    { ...valid, userId: pilotId },
    { ...valid, requestId: null },
    { ...valid, extra: {} },
    "{",
    ...[
      "recipientId",
      "recipi\\u0065ntId",
      "channel",
      "audience",
      "requestId",
    ].flatMap((k) => [
      '{"' + k + '":"other",' + raw.slice(1),
      raw.slice(0, -1) + ',"' + k + '":"other"}',
    ]),
  ]) {
    assert.ok([400, 409].includes((await post(bad)).status!));
  }
  assert.equal((await post(" ".repeat(262145))).status, 413);
  assert.equal((await post(valid, "testDelivery")).status, 403);
  assert.equal(initialized, 0);
  assert.equal(rows.size, 0);
  assert.equal(sent.length, 0);
  for (const channel of ["email", "teams"]) {
    const input = route(channel);
    const index: number = sent.length;
    const response = await post(input);
    assert.equal(response.status, 200);
    assert.equal(sent.length, index + 1);
    const { body } = response;
    assert.equal(body.registrationId, "admin-proof-" + input.requestId);
    assert.equal(body.providerAcceptance, "accepted");
    assert.equal(body.recipientReceipt, "unverified");
    assert.equal(body.reviewRequired, false);
    assert.equal(body.observedCount, 1);
    assert.match(String(body.marker), /^AUTH-TEST-[a-f0-9-]{36}$/);
    const actual: (typeof sent)[number] = sent[index];
    assert.equal(actual.recipient, recipientId);
    assert.equal(actual.channel, channel);
    assert.ok(
      actual.content.includes(String(body.marker)) &&
        actual.content.includes(pilotId),
    );
    for (const item of [
      tenantId,
      recipientId,
      pilotId,
      other,
      "private-",
      "Affected user",
      "method",
      "payload",
    ])
      assert.ok(!JSON.stringify(body).includes(item));
    const row = rows.get(
      deliveryRowKey(body.registrationId + ":" + channel + ":" + recipientId),
    )!;
    assert.equal(row.status, "accepted");
    assert.ok(!JSON.stringify(row).includes(String(body.marker)));
    assert.equal((await post(input)).status, 409);
    assert.equal(sent.length, index + 1);
  }
  for (mode of [
    "lost-create",
    "wildcard",
    "before",
    "after",
    "missing-ack",
    "transport",
  ]) {
    const input = route(),
      count: number = sent.length;
    const { body, status } = await post(input);
    const attempted = !["lost-create", "wildcard"].includes(mode);
    assert.equal(status, 409);
    assert.equal(body.reviewRequired, true);
    assert.equal(body.recipientReceipt, "unverified");
    assert.equal(body.attemptedCount, Number(attempted));
    assert.equal(body.observedCount, Number(mode === "transport"));
    assert.equal(sent.length, count + Number(attempted));
    if (attempted) {
      assert.equal(
        body.providerAcceptance,
        mode === "transport" ? "unknown" : "accepted",
      );
      assert.ok(sent[count].content.includes(String(body.marker)));
    } else assert.ok(!("marker" in body));
    const key = deliveryRowKey(body.registrationId + ":email:" + recipientId);
    const row = rows.get(key)!;
    assert.equal(
      row.status,
      ["after", "missing-ack"].includes(mode)
        ? "accepted"
        : mode === "transport"
          ? "review"
          : "sending",
    );
    const table = {
      async getEntity(partition: string, k: string) {
        assert.equal(partition, tenantId);
        assert.equal(k, key);
        return row;
      },
    } as unknown as TableClient;
    const lookup = await lookupSending(table, tenantId, {
      registrationId: String(body.registrationId),
      recipientId,
      channel: "email",
    });
    assert.equal(
      lookup.status,
      row.status === "sending" ? "sending" : "notSending",
    );
    for (const item of [
      tenantId,
      recipientId,
      pilotId,
      "private-",
      "payload",
      String(body.marker),
    ])
      assert.ok(!JSON.stringify(lookup).includes(item));
    assert.ok(!JSON.stringify(body).includes("private-"));
    assert.ok(!JSON.stringify(row).includes("private-"));
    assert.equal((await post(input)).status, 409);
    assert.equal(sent.length, count + Number(attempted));
  }
  assert.ok([...rows.values()].every((row) => row.status !== "pending"));
  const jobs: Job[] = [];
  t.mock.method(AzureState.prototype, "add", async (job: Job) => {
    jobs.push({ ...job });
    return true;
  });
  t.mock.method(AzureState.prototype, "pending", async function* () {
    yield* jobs.filter((j) => j.status === "pending");
  });
  t.mock.method(AzureState.prototype, "claim", async (job: Job) => {
    job.status = "sending";
    return true;
  });
  t.mock.method(
    AzureState.prototype,
    "finish",
    async (job: Job, status: string) => {
      if (mode === "before") throw Error("private-table-error");
      job.status = status;
      if (mode === "after") throw Error("private-table-error");
    },
  );
  for (mode of ["before", "after", "success"]) {
    jobs.length = 0;
    const start: number = sent.length;
    const { body, status } = await post(
      { userId: pilotId, channel: "email" },
      "testDelivery",
    );
    assert.equal(body.plannedCount, 3);
    assert.equal(jobs[0].audience, "user");
    assert.equal(body.registrationId, jobs[0].registration.id);
    assert.ok(!sent[start].content.includes("AUTH-TEST-"));
    if (mode === "success") {
      assert.equal(status, 200);
      assert.equal(sent.length, start + 3);
      assert.ok("contract" in body);
      assert.deepEqual(
        jobs.map((j) => j.audience),
        ["user", "admin", "admin"],
      );
    } else {
      assert.equal(status, 409);
      assert.equal(body.code, "TestDeliveryReviewRequired");
      assert.equal(body.acceptedCount, 1);
      assert.equal(body.attemptedCount, 1);
      assert.equal(body.observedCount, 0);
      assert.deepEqual(body.lastRoute, { audience: "user", channel: "email" });
      for (const id of [tenantId, pilotId, recipientId, other, "private-"])
        assert.ok(!JSON.stringify(body).includes(id));
      assert.equal(sent.length, start + 1);
      assert.deepEqual(
        jobs.map((j) => j.status),
        [mode === "before" ? "sending" : "accepted", "pending", "pending"],
      );
    }
  }
});

test("a missing reservation ETag cannot authorize a proof", async () => {
  const state = Object.create(AzureState.prototype) as AzureState;
  let inserts = 0;
  Object.assign(state, {
    tenantId,
    table: {
      async createEntity() {
        inserts++;
        return {};
      },
    },
  });
  const job: Job = {
    key: "opaque",
    recipientId,
    channel: "email",
    audience: "admin",
    status: "sending",
    registration: {
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
      userId: pilotId,
      method: "test",
    },
  };
  await assert.rejects(state.reserveProof(job), /StateEtagUnavailable/);
  assert.equal(inserts, 1);
});
