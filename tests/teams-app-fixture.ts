import type { App } from "@microsoft/teams.apps";

export const fixtureAppId = "33333333-3333-4333-8333-333333333333";
export const fixtureAuthorization = "Bearer offline-fixture";
export const fixtureConnectorClaims = {
  iss: "https://api.botframework.com",
  aud: fixtureAppId,
  exp: Math.floor(Date.now() / 1000) + 300,
  serviceurl: "https://example.invalid",
};

type TestContext = {
  activity: Record<string, unknown>;
  ref: Record<string, unknown>;
};

export function createTestTeamsApp() {
  let activityHandler: (context: TestContext) => Promise<void> = async () => {};
  let initializationCalls = 0;
  let requestCalls = 0;
  const sent: Array<{
    conversationId: string;
    serviceUrl: string;
    activity: unknown;
  }> = [];
  const app = {
    on(name: string, handler: (context: TestContext) => Promise<void>) {
      if (name === "activity") activityHandler = handler;
      return app;
    },
    event() {
      return app;
    },
    async initialize() {
      initializationCalls++;
    },
    server: {
      async onRequest(request: { body: unknown }) {
        requestCalls++;
        const activity = request.body as Record<string, unknown>;
        await activityHandler({
          activity,
          ref: {
            channelId: activity.channelId,
            serviceUrl: activity.serviceUrl,
            activityId: activity.id,
            bot: activity.recipient,
            conversation: activity.conversation,
            locale: activity.locale,
            user: activity.from,
          },
        });
        return { status: 200 };
      },
    },
    api: {
      fromServiceUrl({ serviceUrl }: { serviceUrl: string }) {
        return {
          conversations: {
            async createActivity(conversationId: string, activity: unknown) {
              sent.push({ conversationId, serviceUrl, activity });
              return {};
            },
          },
        };
      },
    },
  };
  return {
    app: app as unknown as App,
    sent,
    get initializationCalls() {
      return initializationCalls;
    },
    get requestCalls() {
      return requestCalls;
    },
  };
}
