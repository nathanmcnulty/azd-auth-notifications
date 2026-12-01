import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  toNotificationDeliveryResult,
  toNotificationEnvelope,
} from "../src/contracts.js";

test("predicts Teams resources when either channel CSV selects Teams", async (t) => {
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
    ) as { predictedResources: { type: string }[] };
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

test("maps provider outcomes to safe shared delivery results", () => {
  const result = toNotificationDeliveryResult(
    registration,
    delivery,
    "review",
    "TeamsHttp403_BotDisabledByAdmin",
    environment,
    "2026-09-13T12:35:00.000Z",
    true,
  );

  assert.equal(result.route.transport, "teams.bot");
  assert.equal(result.status, "failed");
  assert.equal(result.failure?.category, "unknown");
  assert.equal(result.failure?.retryable, false);
  assert.equal(result.evidence.providerCode, "TeamsHttp403_BotDisabledByAdmin");
  assert.match(result.idempotencyKey, /^[0-9a-f]{64}$/);
  assert.equal(result.isTest, true);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(registration.userId));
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
