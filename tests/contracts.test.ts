import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  notificationIdempotencyKey,
  toNotificationDeliveryResult,
  toNotificationEnvelope,
} from "../src/contracts.js";

test("development and the root lock target Node.js 26 LTS", async () => {
  const read = (file: string) =>
    readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const manifest = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(process.versions.node.split(".")[0], "26");
  assert.equal((await read(".nvmrc")).trim(), "26");
  assert.equal(manifest.engines.node, "26.x");
  assert.deepEqual(lock.packages[""].engines, manifest.engines);
  assert.match(lock.packages["node_modules/@types/node"].version, /^26\./);
});

test("predicts Linux Flex on Node 26 and Teams resources only for selected channels", async (t) => {
  const bicep = process.env.BICEP_CLI;
  if (!bicep) {
    t.skip("Set BICEP_CLI to a Bicep CLI with snapshot support");
    return;
  }
  const run = promisify(execFile);
  const directory = await mkdtemp(join(tmpdir(), "auth-notifications-bicep-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const file of ["main.bicep", "resources.bicep"]) {
    await copyFile(
      new URL(`../infra/${file}`, import.meta.url),
      join(directory, file),
    );
  }

  const cases = [
    { name: "user", user: "EMAIL, Teams ", admin: "email", enabled: true },
    { name: "admin", user: "email", admin: " tEaMs , EMAIL", enabled: true },
    { name: "email-only", user: " EMAIL ", admin: " email ", enabled: false },
  ];
  for (const { name, user, admin, enabled } of cases) {
    const parameters = join(directory, `${name}.bicepparam`);
    await writeFile(
      parameters,
      `using './main.bicep'
param environmentName = 'offline-test'
param location = 'westus2'
param tenantId = '11111111-1111-1111-1111-111111111111'
param userChannels = '${user}'
param adminChannels = '${admin}'
`,
    );
    await run(bicep, ["snapshot", parameters, "--mode", "overwrite"], {
      timeout: 15_000,
    });
    const snapshot = JSON.parse(
      await readFile(join(directory, `${name}.snapshot.json`), "utf8"),
    ) as {
      predictedResources: {
        id: string;
        type: string;
        kind?: string;
        sku?: { name: string; tier: string };
        properties: {
          reserved?: boolean;
          serverFarmId?: string;
          functionAppConfig?: { runtime: { name: string; version: string } };
        };
      }[];
    };
    const plan = snapshot.predictedResources.find(
      (r) => r.type === "Microsoft.Web/serverfarms",
    );
    const site = snapshot.predictedResources.find(
      (r) => r.type === "Microsoft.Web/sites",
    );
    assert.ok(plan && site, name);
    assert.deepEqual(plan.sku, { name: "FC1", tier: "FlexConsumption" }, name);
    assert.equal(plan.properties.reserved, true, name);
    assert.equal(site.kind, "functionapp,linux", name);
    assert.equal(site.properties.serverFarmId, plan.id, name);
    assert.deepEqual(
      site.properties.functionAppConfig?.runtime,
      { name: "node", version: "26" },
      name,
    );
    const botResources = snapshot.predictedResources
      .map(({ type }) => type)
      .filter((type) => type.startsWith("Microsoft.BotService/"));
    assert.deepEqual(
      botResources.sort(),
      enabled
        ? [
            "Microsoft.BotService/botServices",
            "Microsoft.BotService/botServices/channels",
          ]
        : [],
      name,
    );
  }
});

const environment = {
  name: "auth-notifications-dev",
  tenantId: "11111111-1111-1111-1111-111111111111",
  subscriptionId: "22222222-2222-2222-2222-222222222222",
  resourceGroup: "rg-auth-notifications-dev",
};
const registration = {
  id: "33333333-3333-3333-3333-333333333333",
  userId: "44444444-4444-4444-4444-444444444444",
  occurredAt: "2026-09-13T12:34:56.000Z",
  method: "Microsoft Authenticator",
  correlationId: "55555555-5555-5555-5555-555555555555",
};
const delivery = {
  key: "internal-key",
  audience: "user" as const,
  channel: "teams" as const,
  recipientId: registration.userId,
};

test("maps registration events to the shared notification envelope", () => {
  assert.deepEqual(toNotificationEnvelope(registration, environment), {
    schemaVersion: "1.0",
    eventId: registration.id,
    eventType: "microsoftGraph.authenticationMethodRegistration",
    source: "microsoftGraph.directoryAudit",
    occurredAt: registration.occurredAt,
    severity: "informational",
    correlationId: registration.correlationId,
    isTest: false,
    environment,
    data: { method: registration.method },
  });
});

test("matches the azd-reference v1 route idempotency fixture", () => {
  assert.equal(
    notificationIdempotencyKey(
      "event-42",
      "entra.pim.roleActivated",
      "admin-primary",
      "11111111-1111-4111-8111-111111111111",
    ),
    "959a7297c0a6959906bcae516f1179312cb439d30923699f6c1c3cf08351ea37",
  );
});

const recordedAt = "2026-09-13T12:35:00.000Z";
const expectedTeamsResult = {
  schemaVersion: "1.0",
  eventId: registration.id,
  eventType: "microsoftGraph.authenticationMethodRegistration",
  correlationId: registration.correlationId,
  idempotencyKey:
    "c47fc83e27ab74d8743d626fea59ef47d1006f72ae4b508f48b06c9c1bbfa167",
  route: {
    id: "user.teams.fc1bf13cf814d160",
    audience: "user",
    transport: "teams.bot",
  },
  recordedAt,
  isTest: true,
  environment,
};

test("reports provider acceptance at the transport boundary", () => {
  assert.deepEqual(
    toNotificationDeliveryResult(
      registration,
      delivery,
      "accepted",
      undefined,
      environment,
      recordedAt,
      true,
    ),
    { ...expectedTeamsResult, status: "succeeded", attempt: 1, evidence: {} },
  );
});

test("reports known duplicate suppression without recording another attempt", () => {
  assert.deepEqual(
    toNotificationDeliveryResult(
      registration,
      delivery,
      "alreadyDelivered",
      undefined,
      environment,
      recordedAt,
      true,
    ),
    {
      ...expectedTeamsResult,
      status: "alreadyDelivered",
      attempt: 0,
      evidence: {},
    },
  );
});

const failureFixtures = [
  ["teams", "TeamsHttp403_BotDisabledByAdmin", "unknown"],
  ["teams", "DeliveryOutcomeUnknown", "unknown"],
  ["teams", "TeamsConversationUnavailable", "destinationUnavailable"],
  ["email", "RecipientMailboxUnavailable", "destinationUnavailable"],
  ["email", "TeamsConversationUnavailable", "unknown"],
] as const;

for (const [channel, code, category] of failureFixtures) {
  test(`reports ${channel} ${code} as ${category}`, () => {
    const result = toNotificationDeliveryResult(
      registration,
      { ...delivery, channel },
      "review",
      code,
      environment,
      recordedAt,
      true,
    );
    assert.equal(
      result.route.transport,
      channel === "teams" ? "teams.bot" : "email.graph",
    );
    assert.equal(result.status, "failed");
    assert.equal(result.attempt, 1);
    assert.equal(result.skipReason, undefined);
    assert.deepEqual(result.failure, { category, retryable: false, code });
    assert.deepEqual(result.evidence, { providerCode: code });
    assert.doesNotMatch(
      JSON.stringify(result),
      new RegExp(registration.userId),
    );
  });
}

test("omits raw failure content from route results", () => {
  const result = toNotificationDeliveryResult(
    registration,
    delivery,
    "review",
    "upstream error with recipient@example.invalid",
    environment,
  );
  assert.deepEqual(result.failure, { category: "unknown", retryable: false });
  assert.deepEqual(result.evidence, {});
});

test("maps suppressed work to a policy skip without exposing the recipient", () => {
  const result = toNotificationDeliveryResult(
    registration,
    { ...delivery, audience: "admin" },
    "suppressed",
    "DeliveryNoLongerEligible",
    environment,
  );

  assert.equal(result.status, "skipped");
  assert.equal(result.skipReason, "suppressedByPolicy");
  assert.equal(result.route.audience, "admin");
  assert.equal(result.evidence.providerCode, "DeliveryNoLongerEligible");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(registration.userId));
});
