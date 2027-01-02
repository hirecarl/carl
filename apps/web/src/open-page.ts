import { memberId, pageSlug, workspaceId } from "@carl/core";
import { account } from "@carl/db";
import { symmetricDecrypt } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { redirect } from "react-router";
import { z } from "zod";
import { authForm } from "./auth-form.js";
import { agentData } from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";

const target = z.object({ team: workspaceId, page: pageSlug });
const claims = z.object({
  "https://slack.com/team_id": workspaceId,
  "https://slack.com/user_id": memberId,
});

const requested = (request: Request) =>
  target.safeParse(Object.fromEntries(new URL(request.url).searchParams));

/** Who a Slack ID token names. It came from Slack at sign-in and is stored encrypted. */
function identity(token: string) {
  try {
    const payload = token.split(".")[1] ?? "";
    return claims.parse(JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))));
  } catch {
    return undefined;
  }
}

/** The Slack member this person signed in as, if it was in that workspace. */
async function signedInMember(services: Services, userId: string, team: string) {
  const rows = await services.db
    .select({ member: account.accountId, token: account.idToken })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "slack")))
    .all();
  for (const { member, token } of rows) {
    if (!token) continue;
    const key = services.config.BETTER_AUTH_SECRET;
    const found = identity(await symmetricDecrypt({ key, data: token }).catch(() => ""));
    if (
      found?.["https://slack.com/team_id"] === team &&
      found["https://slack.com/user_id"] === member
    )
      return found["https://slack.com/user_id"];
  }
}

/**
 * Lets a member in to a published page (ADR 0057). Any member may come here, also one whose
 * workspace was added by someone else, so this asks who signed in and not which organization they
 * have. The workspace then checks the member, and the answer never says why a page stays closed.
 */
export async function openPage(request: Request, services: Services) {
  const link = requested(request);
  if (!link.success) return { state: "missing" as const };
  const { team, page } = link.data;
  const session = await services.auth.session(request.headers);
  if (!session) return { state: "signed-out" as const };
  const member = await signedInMember(services, session.userId, team);
  const url =
    member &&
    (await agentData(() =>
      Promise.resolve(
        services.connections?.openPage({ workspaceId: team, memberId: member, page }),
      ),
    ));
  return url ? redirect(url) : { state: "closed" as const };
}

/** Signs in with Slack and comes back to the same page. */
export function signInToPage(request: Request, services: Services) {
  const link = requested(request);
  const back = link.success ? `/open-page?${new URLSearchParams(link.data).toString()}` : "/app";
  return authForm(request, services, "signIn", back);
}
