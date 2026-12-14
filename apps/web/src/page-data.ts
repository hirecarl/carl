import { dailyOrgSpend, orgActivity, orgRunsOnOwnKey, planStatus } from "@carl/billing";
import { microUsd, workspaceId } from "@carl/core";
import type { OrgId } from "@carl/core";
import { slackAppId } from "@carl/slack";
import { redirect } from "react-router";
import { z } from "zod";
import type { WebEnv } from "./services.js";
import {
  agentData,
  dashboardCaller,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";

type Services = ReturnType<WebEnv["Variables"]["services"]>;

const statuses = z.object({
  checkout: z.enum(["success", "cancelled"]).optional(),
  plan: z.enum(["success", "cancelled"]).optional(),
  autotopup: z.enum(["saved", "card-removed"]).optional(),
  installed: z.literal("1").optional(),
  github: z.literal("linked").optional(),
  error: z
    .enum([
      "not-allowed",
      "amount",
      "region",
      "plan-unavailable",
      "plan-active",
      "slack-state",
      "slack-denied",
      "slack-oauth",
      "slack-conflict",
      "github-state",
      "github-denied",
      "github-oauth",
      "github-conflict",
      "github-none",
      "github-not-admin",
      "auto-top-up-card",
      "auto-top-up-invalid",
    ])
    .optional(),
});

const cursorTime = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative());
const cursorId = z.string().min(1).max(128);
const cursor = z.union([
  z.object({ before: cursorTime, after: z.null(), id: cursorId }),
  z.object({ before: z.null(), after: cursorTime, id: cursorId }),
]);
const pageLink = (
  direction: "before" | "after",
  { createdAt, id }: { createdAt: number; id: string },
) => `?${direction}=${String(createdAt)}&id=${encodeURIComponent(id)}`;
const slackDestination = z.object({ app: slackAppId, team: workspaceId });

export async function appPage(
  request: Request,
  { auth, ledger, installations, github, autoTopUps, db, config }: Services,
) {
  const session = await auth.session(request.headers);
  if (!session) return redirect("/");
  const active = session.org;
  const query = Object.fromEntries(new URL(request.url).searchParams);
  const parsed = statuses.safeParse(query);
  const status = parsed.success ? parsed.data : {};
  if (!active) return { ...status, active: null, slackUrl: undefined, team: undefined };
  const [credits, plan, ownKey, workspaces, repositories, autoTopUp] = await Promise.all([
    ledger.balances(active.id),
    planStatus(db, active.id),
    // The org line reads "own key" only once every workspace runs on its own key.
    orgRunsOnOwnKey(db, active.id),
    installations().then((store) => store.listForOrg(active.id)),
    github?.installations.listForOrg(active.id),
    autoTopUps.view(active.id, Date.now()),
  ]);
  const destination = slackDestination.safeParse(query);
  const slackUrl =
    status.installed &&
    destination.success &&
    workspaces.some(({ teamId }) => teamId === destination.data.team)
      ? `https://slack.com/app_redirect?${new URLSearchParams(destination.data).toString()}`
      : undefined;
  return {
    ...status,
    slackUrl,
    team: workspaces.find(({ teamId }) => teamId === query.team)?.teamId ?? workspaces[0]?.teamId,
    active: {
      // Included credits reset each paid month; purchased credits never expire.
      credits,
      balance: credits.total,
      plan,
      ownKey,
      planAvailable: Boolean(config.STRIPE_PLAN_PRICE_ID),
      workspaces,
      github: repositories,
      canInstall: active.canInstall,
      autoTopUp,
    },
  };
}

/** The organization's Carl charges for each of the last 30 UTC days. */
async function spendHistory(db: Services["db"], org: OrgId, now: number) {
  const daily = await dailyOrgSpend(db, org, now);
  const total = microUsd(daily.reduce((sum, { amount }) => sum + amount, 0));
  return { daily, total, average: microUsd(Math.round(total / daily.length)) };
}

export async function usagePage(
  request: Request,
  { auth, db, config }: Services,
  now = Date.now(),
) {
  const session = await auth.session(request.headers);
  if (!session) return redirect("/");
  const active = session.org;
  if (!active) return redirect("/app?error=not-allowed");
  const query = new URL(request.url).searchParams;
  const position = cursor.safeParse({
    before: query.get("before"),
    after: query.get("after"),
    id: query.get("id"),
  });
  if (!position.success && ["before", "after", "id"].some((key) => query.has(key))) {
    return new Response("Invalid usage history cursor", { status: 400 });
  }
  const at = position.success ? position.data : undefined;
  const [page, history] = await Promise.all([
    orgActivity(db, active.id, {
      limit: 25,
      feeBps: config.CARL_FEE_BPS,
      ...(at?.before != null && { before: { createdAt: at.before, id: at.id } }),
      ...(at?.after != null && { after: { createdAt: at.after, id: at.id } }),
    }),
    spendHistory(db, active.id, now),
  ]);
  return {
    ...history,
    items: page.items,
    older: page.older && pageLink("before", page.older),
    newer: page.newer && pageLink("after", page.newer),
  };
}

export async function overviewPage(request: Request, services: Services, now = Date.now()) {
  const [page, scope] = await Promise.all([
    appPage(request, services),
    dashboardCaller(request, services),
  ]);
  if (page instanceof Response) return page;
  if (scope instanceof Response) return scope;
  const { session } = scope;
  const data = {
    ...page,
    history: session.org && (await spendHistory(services.db, session.org.id, now)),
  };
  const binding = services.connections;
  const caller = scope.caller;
  if (!caller || !binding)
    return {
      ...data,
      overview: {
        notice: data.team ? (binding ? fullMemberRequired : dashboardUnavailable) : undefined,
      },
    };
  const [settings, connections, schedules] = await Promise.all([
    agentData(() => binding.settings(caller)),
    agentData(() => binding.list(caller)),
    agentData(() => binding.schedules(caller)),
  ]);
  return {
    ...data,
    overview: {
      notice:
        !settings || !connections || !schedules
          ? dashboardUnavailable
          : settings.role === "ineligible"
            ? fullMemberRequired
            : undefined,
      mode: settings?.role !== "ineligible" ? settings?.aiMode?.mode : undefined,
      spend: settings?.role !== "ineligible" ? settings?.spend.member : undefined,
      receipts: settings?.role !== "ineligible" ? settings?.receipts : undefined,
      connections:
        connections?.role !== "ineligible"
          ? connections?.connections.filter(({ status }) => status === "active").length
          : undefined,
      schedules:
        schedules?.role !== "ineligible"
          ? schedules?.schedules.filter(({ status }) => status === "active").length
          : undefined,
    },
  };
}
