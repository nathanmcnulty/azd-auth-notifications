import type { HttpRequest, HttpResponseInit } from "@azure/functions";
import { randomUUID } from "node:crypto";
import { planDeliveries, type Config } from "./core.js";
import type { Job } from "./engine.js";
import type { AzureState } from "./state.js";
import { readBoundedJsonObject } from "./http-body.js";

const nonce =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const headers = { "Cache-Control": "no-store" };

export async function adminProof(
  request: HttpRequest,
  config: Config,
  state: Pick<AzureState, "init" | "reserveProof" | "finish">,
  send: (job: Job) => Promise<void>,
): Promise<HttpResponseInit> {
  const reject = (status: number, code: string) => ({
    status,
    headers,
    jsonBody: { code },
  });
  if (config.enabled)
    return reject(409, "TestDeliveryRequiresCollectionDisabled");
  if (config.allUsers || !config.pilotUserIds.length)
    return reject(400, "TestDeliveryRequiresExplicitPilot");
  const parsed = await readBoundedJsonObject(request, {
    uniqueStringFields: true,
  });
  if (parsed.response)
    return reject(parsed.response.status ?? 400, "InvalidAdminProof");
  const { pilotId, tenantId, audience, channel, recipientId, requestId } =
    parsed.body;
  if (
    Object.keys(parsed.body).length !== 6 ||
    typeof requestId !== "string" ||
    !nonce.test(requestId) ||
    typeof pilotId !== "string" ||
    typeof recipientId !== "string" ||
    audience !== "admin" ||
    (channel !== "teams" && channel !== "email")
  )
    return reject(400, "InvalidAdminProof");
  if (tenantId !== config.tenantId || !config.pilotUserIds.includes(pilotId))
    return reject(403, "AdminProofScopeMismatch");

  const registration = {
    id: `admin-proof-${requestId}`,
    userId: pilotId,
    occurredAt: new Date().toISOString(),
    method: "Test authentication method",
  };
  // The ordinary planner deliberately lets user content win a shared key.
  // Never manufacture an admin route by removing the user before planning.
  const routes = planDeliveries(registration, {
    ...config,
    enabled: true,
  }).filter(
    (route) => route.channel === channel && route.recipientId === recipientId,
  );
  if (routes.length !== 1 || routes[0].audience !== audience)
    return reject(409, "AdminProofRouteMismatch");

  const job: Job = { ...routes[0], registration, status: "sending" };
  const summary = {
    registrationId: registration.id,
    audience,
    channel,
    plannedCount: 1,
    recipientReceipt: "unverified",
  };
  try {
    await state.init();
    await state.reserveProof(job);
  } catch {
    // The create may have committed. Never fall back to pending or resend.
    return {
      status: 409,
      headers,
      jsonBody: {
        ...summary,
        code: "AdminProofReservationUnconfirmed",
        reviewRequired: true,
        attemptedCount: 0,
        observedCount: 0,
      },
    };
  }

  // Keep this out of table payloads, the v1 contract and production content.
  const marker = `AUTH-TEST-${randomUUID()}`;
  let accepted = false;
  try {
    await send({
      ...job,
      registration: {
        ...registration,
        method: `${registration.method} [${marker}]`,
      },
    });
    accepted = true;
  } catch {
    // Neither a provider error nor a missing acknowledgement proves non-delivery.
  }
  let recorded = false;
  try {
    await state.finish(
      job,
      accepted ? "accepted" : "review",
      accepted ? "" : "DeliveryOutcomeUnknown",
      true,
    );
    recorded = true;
  } catch {
    // A lost acknowledgement can leave either sending or a terminal row.
  }
  const reviewRequired = !accepted || !recorded;
  return {
    status: reviewRequired ? 409 : 200,
    headers,
    jsonBody: {
      ...summary,
      marker,
      attemptedCount: 1,
      observedCount: recorded ? 1 : 0,
      code: reviewRequired
        ? "TestDeliveryReviewRequired"
        : "AdminProofAccepted",
      providerAcceptance: accepted ? "accepted" : "unknown",
      reviewRequired,
    },
  };
}
