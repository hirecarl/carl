import { memberId, workspaceId } from "@carl/core";
import { account } from "@carl/db";
import { and, eq } from "drizzle-orm";
import { redirect } from "react-router";
import type { z } from "zod";
import { logRequestError } from "./log.js";
import type { WebEnv } from "./services.js";

export type Services = ReturnType<WebEnv["Variables"]["services"]>;

export async function dashboardSession(request: Request, services: Services, team?: string) {
  const session = await services.auth.session(request.headers);
  if (!session) return redirect("/");
  const workspaces = session.org
    ? await (await services.installations()).listForOrg(session.org.id)
    : [];
  const selected = team ?? new URL(request.url).searchParams.get("team");
  const chosen = workspaces.find(({ teamId }) => teamId === selected) ?? workspaces[0];
  return { session, workspaces, chosen };
}

/** Resolve the Slack identity from the login, never from submitted form fields. */
export async function dashboardCaller(request: Request, services: Services, team?: string) {
  const scope = await dashboardSession(request, services, team);
  if (scope instanceof Response) return scope;
  const { session, chosen } = scope;
  if (!session.org || !chosen || (team !== undefined && team !== chosen.teamId)) {
    return { session, team: chosen?.teamId };
  }
  const row = await services.db
    .select({ accountId: account.accountId })
    .from(account)
    .where(and(eq(account.userId, session.userId), eq(account.providerId, "slack")))
    .get();
  const member = memberId.safeParse(row?.accountId);
  const parsed = workspaceId.parse(chosen.teamId);
  return {
    session,
    team: parsed,
    caller: member.success
      ? { workspaceId: parsed, memberId: member.data, orgId: session.org.id }
      : undefined,
  };
}

export const dashboardUnavailable = "This page isn't available right now. Use Carl in Slack.";
export const fullMemberRequired =
  "Sign in with a full member account for this Slack workspace. An admin may also have limited who can use Carl.";

export function dashboardPost(request: Request, services: Services) {
  return (
    request.method === "POST" && request.headers.get("Origin") === services.config.BETTER_AUTH_URL
  );
}

export async function agentData<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    // RPC exceptions can contain submitted values, so the log gets a code and the browser nothing.
    logRequestError(error);
    return undefined;
  }
}

/** A posted form with who sent it and the agent to ask, or the answer that ends the request. */
export async function dashboardForm<Fields>(
  request: Request,
  services: Services,
  form: z.ZodType<Fields>,
  invalid: string,
) {
  if (!dashboardPost(request, services))
    return new Response("Invalid request origin", { status: 403 });
  const input = await agentData(() => request.formData());
  const team = workspaceId.safeParse(input?.get("team"));
  if (!input || !team.success) return { notice: "Choose a Slack workspace." };
  const fields = form.safeParse(Object.fromEntries(input));
  if (!fields.success) return { notice: invalid };
  const scope = await dashboardCaller(request, services, team.data);
  if (scope instanceof Response) return scope;
  const { caller } = scope;
  const binding = services.connections;
  if (!binding) return { notice: dashboardUnavailable };
  if (!caller) return { notice: fullMemberRequired };
  return { binding, caller, input, fields: fields.data };
}
