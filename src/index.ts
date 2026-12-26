import { adminProof } from "./admin-proof.js";
import { app } from "@azure/functions";
import { randomUUID } from "node:crypto";
import {
  parseConfig,
  planDeliveries,
  renderNotification,
  type Registration,
} from "./core.js";
import { collect, dispatch, type DispatchOutcome, type Job } from "./engine.js";
import { AzureState } from "./state.js";
import { Graph } from "./graph.js";
import { ManagedIdentityTeamsBot } from "./bot.js";
import { readBoundedJsonObject } from "./http-body.js";
import {
  toNotificationDeliveryResult,
  toNotificationEnvelope,
} from "./contracts.js";
app.setup({ enableHttpStream: true });
const config = parseConfig(process.env);
const RETENTION_BATCH_LIMIT = 25;
const state = new AzureState(
  `https://${process.env.STORAGE_ACCOUNT_NAME}.table.core.windows.net`,
  config.tenantId,
);
const graph = new Graph(config.tenantId);
const teamsEnabled = [...config.userChannels, ...config.adminChannels].includes(
  "teams",
);
const teamsAppId = process.env.TEAMS_BOT_APP_ID;
if (teamsEnabled && !teamsAppId) throw Error("TeamsBotAppIdRequired");
const bot = teamsEnabled
  ? new ManagedIdentityTeamsBot(teamsAppId!, config.tenantId, state, console)
  : undefined;
const contractEnvironment = () => ({
  name: process.env.AZURE_ENV_NAME || "local",
  tenantId: config.tenantId,
  ...(process.env.AZURE_SUBSCRIPTION_ID
    ? { subscriptionId: process.env.AZURE_SUBSCRIPTION_ID }
    : {}),
  ...(process.env.AZURE_RESOURCE_GROUP
    ? { resourceGroup: process.env.AZURE_RESOURCE_GROUP }
    : {}),
});
async function send(job: Job, privateProof = false) {
  const message = renderNotification(
    job.registration,
    job.audience,
    config.helpdeskText,
  );
  if (job.channel === "email")
    await graph.email(
      config.senderUserId!,
      await graph.recipient(job.recipientId),
      message.subject,
      message.html,
    );
  else {
    if (!bot) throw Error("TeamsNotConfigured");
    await bot.sendToEntraUser(job.recipientId, message.card, privateProof);
  }
}
app.timer("registrationNotifications", {
  schedule: "0 */5 * * * *",
  useMonitor: true,
  handler: async (_timer, context) => {
    if (!config.enabled && config.terminalPayloadRetentionDays === 0) return;
    await state.init();
    // Notification work precedes optional detail compaction in each cycle.
    const attempted = config.enabled ? await dispatch(config, state, send) : 0;
    const queued = config.enabled ? await collect(config, state, graph) : 0;
    const now = new Date();
    const retention =
      config.terminalPayloadRetentionDays > 0
        ? await state.compactTerminalPayloads(
            new Date(
              now.getTime() -
                config.terminalPayloadRetentionDays * 24 * 60 * 60 * 1000,
            ),
            RETENTION_BATCH_LIMIT,
            now,
          )
        : {
            compacted: 0,
            conflicts: 0,
            sweepCompleted: false,
            cursorConflict: false,
            cursorReset: false,
          };
    context.log("Registration notification cycle", {
      queued,
      attempted,
      retentionCompacted: retention.compacted,
      retentionConflicts: retention.conflicts,
      retentionSweepCompleted: retention.sweepCompleted,
      retentionCursorConflict: retention.cursorConflict,
      retentionCursorReset: retention.cursorReset,
    });
  },
});
if (bot)
  app.http("teamsMessages", {
    route: "messages",
    methods: ["POST"],
    authLevel: "anonymous",
    handler: (request) => bot.handle(request),
  });
app.http("adminProofV1", {
  route: "test-delivery/admin-proof-v1",
  methods: ["POST"],
  authLevel: "function",
  handler: (request) =>
    adminProof(request, config, state, (job) => send(job, true)),
});
app.http("testDelivery", {
  route: "test-delivery",
  methods: ["POST"],
  authLevel: "function",
  handler: async (request) => {
    if (config.enabled)
      return {
        status: 409,
        jsonBody: { code: "TestDeliveryRequiresCollectionDisabled" },
      };
    if (config.allUsers || config.pilotUserIds.length === 0)
      return {
        status: 400,
        jsonBody: { code: "TestDeliveryRequiresExplicitPilot" },
      };
    const parsed = await readBoundedJsonObject(request);
    if (parsed.response)
      return {
        status: parsed.response.status,
        jsonBody: {
          code:
            parsed.response.status === 413
              ? "TestDeliveryBodyTooLarge"
              : "TestDeliveryInvalidBody",
        },
      };
    const body = parsed.body;
    const userId =
      typeof (body as { userId?: unknown })?.userId === "string"
        ? (body as { userId: string }).userId.toLowerCase()
        : undefined;
    if (!userId || !config.pilotUserIds.includes(userId))
      return { status: 403, jsonBody: { code: "TestDeliveryUserNotPilot" } };
    const channel = (body as { channel?: unknown }).channel;
    if (channel !== undefined && channel !== "email" && channel !== "teams")
      return { status: 400, jsonBody: { code: "TestDeliveryInvalidChannel" } };
    const registration: Registration = {
      id: randomUUID(),
      userId,
      occurredAt: new Date().toISOString(),
      method: "Test authentication method",
    };
    const effectiveConfig = { ...config, enabled: true, allUsers: false };
    const jobs = planDeliveries(registration, effectiveConfig)
      .filter(
        (delivery) => channel === undefined || delivery.channel === channel,
      )
      .map((delivery) => ({ ...delivery, registration, status: "pending" }));
    if (jobs.length === 0)
      return {
        status: 400,
        jsonBody: { code: "TestDeliveryChannelNotConfigured" },
      };
    const planned = new Map(jobs.map((job) => [job.key, job]));
    const plannedKeys = new Set(planned.keys());
    const outcomes: DispatchOutcome[] = [];
    let attemptedCount = 0;
    let acceptedCount = 0;
    let lastRoute: Pick<Job, "channel" | "audience"> | undefined;
    try {
      await state.init();
      for (const job of jobs) await state.add(job);
      await dispatch(
        effectiveConfig,
        state,
        async (job) => {
          const route = planned.get(job.key)!;
          lastRoute = { audience: route.audience, channel: route.channel };
          attemptedCount++;
          await send(job);
          acceptedCount++;
        },
        jobs.length,
        plannedKeys,
        (outcome) => outcomes.push(outcome),
      );
    } catch {
      return {
        status: 409,
        headers: { "Cache-Control": "no-store" },
        jsonBody: {
          code: "TestDeliveryReviewRequired",
          reviewRequired: true,
          registrationId: registration.id,
          plannedCount: jobs.length,
          observedCount: outcomes.length,
          attemptedCount,
          acceptedCount,
          ...(lastRoute ? { lastRoute } : {}),
          recipientReceipt: "unverified",
        },
      };
    }
    const observed = new Map(outcomes.map((outcome) => [outcome.key, outcome]));
    if (
      outcomes.length !== jobs.length ||
      observed.size !== plannedKeys.size ||
      jobs.some((job) => !observed.has(job.key))
    ) {
      return {
        status: 409,
        jsonBody: {
          code: "TestDeliveryIncomplete",
          registrationId: registration.id,
          plannedCount: jobs.length,
          observedCount: outcomes.length,
        },
      };
    }
    const environment = contractEnvironment();
    const envelope = toNotificationEnvelope(registration, environment, true);
    const deliveryResults = jobs.map((job) => {
      const outcome = observed.get(job.key)!;
      return toNotificationDeliveryResult(
        job.registration,
        job,
        outcome.status,
        outcome.code,
        environment,
        undefined,
        true,
      );
    });
    return {
      status: 200,
      jsonBody: {
        registrationId: registration.id,
        plannedCount: jobs.length,
        deliveries: outcomes,
        contract: { envelope, deliveries: deliveryResults },
      },
    };
  },
});
app.http("health", {
  route: "health",
  methods: ["GET"],
  authLevel: "function",
  handler: async () => ({
    jsonBody: {
      status: "ready",
      collectionEnabled: config.enabled,
      testDeliveryRouteAccounting: "v1",
      adminProof: "v1",
      version: "0.1.0",
    },
  }),
});
