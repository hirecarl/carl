import { BOT_SCOPES } from "@carl/slack";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { z } from "zod";
import manifest from "../slack-manifest.json";
import selfHostManifest from "../slack-manifest.selfhost.json";
import { ingress } from "../src/ingress.js";

const manifestScopes = z.object({
  oauth_config: z.object({ scopes: z.object({ bot: z.array(z.string()) }) }),
});

it("uses the manifest's bot scopes for hosted Slack OAuth", () => {
  expect(BOT_SCOPES).toEqual(manifestScopes.parse(manifest).oauth_config.scopes.bot);
});

it("grants file uploads on both install paths", () => {
  for (const app of [manifest, selfHostManifest]) {
    expect(app.oauth_config.scopes.bot).toContain("files:write");
  }
  expect(BOT_SCOPES).toContain("files:write");
  expect(BOT_SCOPES).toContain("files:read");
});

it("declares Carl as an agent app and subscribes to the agent surface events", () => {
  for (const app of [manifest, selfHostManifest]) {
    expect(app.features).toHaveProperty("agent_view");
    expect(app.oauth_config.scopes.bot).toContain("assistant:write");
  }
  expect(manifest.settings.event_subscriptions.bot_events).toEqual(
    expect.arrayContaining([
      "app_context_changed",
      "agent_session_stopped",
      "agent_session_title_changed",
      "app_home_opened",
      "message.im",
    ]),
  );
});

it("fills in the self-host manifest with HTTPS endpoints and the hosted bot scopes and events", async () => {
  const response = await ingress.request(
    "http://carl.example.test/setup/slack-manifest.json",
    {},
    env,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(selfHostManifest.settings.event_subscriptions.bot_events).toEqual(
    manifest.settings.event_subscriptions.bot_events,
  );
  expect(manifest.settings.event_subscriptions.bot_events).toEqual(
    expect.arrayContaining(["channel_created", "member_joined_channel"]),
  );
  expect(BOT_SCOPES).toEqual(expect.arrayContaining(["channels:read", "channels:join"]));
  expect(selfHostManifest.settings).not.toHaveProperty("interactivity");
  expect(await response.json()).toEqual({
    ...selfHostManifest,
    oauth_config: { scopes: { bot: manifest.oauth_config.scopes.bot } },
    settings: {
      ...selfHostManifest.settings,
      event_subscriptions: {
        request_url: "https://carl.example.test/slack/events",
        bot_events: manifest.settings.event_subscriptions.bot_events,
      },
      interactivity: {
        is_enabled: true,
        request_url: "https://carl.example.test/slack/interactivity",
      },
    },
  });
});
