import { UpstreamError, memberId, withAbort, workspaceId } from "@carl/core";
import { SlackAPIClient } from "slack-web-api-client";
import { z } from "zod";
import { slackTimeoutMs } from "./client.js";

/** Bot scopes shared by hosted installs and the self-host Slack manifest. */
export const BOT_SCOPES = Object.freeze([
  "app_mentions:read",
  "assistant:write",
  "chat:write",
  "channels:history",
  "files:read",
  "files:write",
  "channels:read",
  "channels:join",
  "groups:history",
  "im:history",
  "im:write",
  "mpim:history",
  "users:read",
]);

interface InstallRedirect {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
}

interface InstallExchange {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly code: string;
  readonly redirectUri: string;
}

export const slackAppId = z.string().regex(/^A[A-Z0-9]+$/);

const botInstall = z.object({
  ok: z.literal(true),
  app_id: slackAppId,
  is_enterprise_install: z.literal(false).optional(),
  team: z.object({ id: workspaceId, name: z.string().min(1) }),
  bot_user_id: memberId,
  access_token: z.string().min(1),
  token_type: z.literal("bot"),
  authed_user: z.object({ id: memberId }),
  scope: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.string().trim().min(1))),
});

/** Builds Slack's OAuth authorization URL for a workspace install. */
export function slackInstallUrl({ clientId, redirectUri, state }: InstallRedirect): URL {
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.search = new URLSearchParams({
    client_id: clientId,
    scope: BOT_SCOPES.join(","),
    redirect_uri: redirectUri,
    state,
  }).toString();
  return url;
}

/** Exchanges a one-time OAuth code for a Slack workspace bot installation. */
export async function exchangeInstallCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
}: InstallExchange) {
  const client = new SlackAPIClient(undefined, { retryHandlers: [], throwSlackAPIError: false });
  let response: Awaited<ReturnType<typeof client.oauth.v2.access>>;
  try {
    response = await withAbort(AbortSignal.timeout(slackTimeoutMs), () =>
      client.oauth.v2.access({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    );
  } catch {
    // Transport errors can include Slack's raw response and credentials.
    throw new UpstreamError("Slack OAuth code exchange failed");
  }

  const install = botInstall.safeParse(response);
  if (!install.success)
    throw new UpstreamError("Slack did not return a valid workspace bot install");
  const { app_id, team, bot_user_id, access_token, authed_user, scope } = install.data;
  return {
    appId: app_id,
    teamId: team.id,
    teamName: team.name,
    botUserId: bot_user_id,
    botToken: access_token,
    installerUserId: authed_user.id,
    scopes: scope,
  };
}
