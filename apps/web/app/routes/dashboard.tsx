import { PLAN_INCLUDED_CREDITS, PLAN_PRICE } from "@carl/config";
import { formatUsd, microUsd } from "@carl/core";
import {
  CalendarClock,
  ChevronRight,
  Circle,
  CircleCheck,
  CreditCard,
  Gauge,
  Plug,
} from "lucide-react";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { balanceUsd } from "../../src/money-format.js";
import { overviewPage } from "../../src/page-data.js";
import { receiptLines } from "@carl/slack";
import { Empty, Meter, Notice, PageTitle, Panel, WorkspaceLink } from "../dashboard-ui.js";
import { dayAndTime, fullDay, shortDay } from "../dates.js";
import { ReceiptLines } from "../receipt-lines.js";
import { UsageChart } from "../usage-chart.js";
import { dashboardLink } from "../dashboard-link.js";
import { servicesContext } from "../context.js";
import type { Route } from "./+types/dashboard.js";

const wholeDollars = (amount: number) => formatUsd(microUsd(amount)).replace(/\.00$/, "");

const errors = new Map(
  Object.entries({
    "not-allowed": "You do not have permission for this action.",
    "slack-state": "This Slack connection request expired or is invalid. Try again.",
    "slack-denied": "Slack connection cancelled.",
    "slack-oauth": "Could not connect to Slack. Try again.",
    "slack-conflict": "This Slack workspace is already connected to another organization.",
    "github-state": "This GitHub connection request expired or is invalid. Try again.",
    "github-denied": "GitHub connection cancelled.",
    "github-oauth": "Could not connect to GitHub. Try again.",
    "github-conflict": "This GitHub installation is already connected to another organization.",
    "github-none": "No matching installation is accessible to your GitHub account.",
    "github-not-admin": "Ask a GitHub organization owner to link this installation.",
  }),
);

export function loader({ request, context }: Route.LoaderArgs) {
  return overviewPage(request, context.get(servicesContext)());
}

type ActiveOrg = NonNullable<Route.ComponentProps["loaderData"]["active"]>;

function SetupChecklist({
  workspaces,
  canInstall,
  plan,
  planAvailable,
  github,
  ownKey,
  team,
}: ActiveOrg & { readonly team: string | undefined }) {
  const hasSlack = workspaces.length > 0;
  const hasPlan = plan.state === "active";
  if (hasSlack && hasPlan) return null;
  const steps = [
    {
      title: "Add Carl to Slack",
      done: hasSlack,
      href: canInstall ? "/slack/install" : undefined,
      action: hasSlack ? "Add another workspace" : "Add to Slack",
      detail: !hasSlack && !canInstall ? "An organization owner or admin can add Carl." : undefined,
      slackConsent: true,
    },
    {
      title: "Start your plan",
      done: hasPlan,
      href:
        hasSlack && canInstall && planAvailable && !hasPlan
          ? dashboardLink("/app/billing#plan", team)
          : undefined,
      action: "Start the plan",
      // On its own key a workspace gets no monthly credits, so none are promised here.
      detail: ownKey
        ? `${wholeDollars(PLAN_PRICE)} a month. Carl starts working once it is paid.`
        : `${wholeDollars(PLAN_PRICE)} a month, with ${wholeDollars(PLAN_INCLUDED_CREDITS)} of credits included. Carl starts working once it is paid.`,
    },
    {
      title: "Connect GitHub (optional)",
      done: Boolean(github?.length),
      href: github && canInstall ? "/github/install" : undefined,
      action: "Install GitHub App",
      detail: github
        ? "Let Carl open pull requests from Slack."
        : "GitHub is currently unavailable.",
    },
  ];
  const next = steps.find((step) => !step.done && step.href);
  return (
    <Panel id="setup" title="Set up Carl">
      <ol className="panel-body setup-steps">
        {steps.map((step) => {
          const look = step === next ? "btn accent" : "btn";
          const Mark = step.done ? CircleCheck : Circle;
          return (
            <li
              key={step.title}
              className="step"
              data-done={step.done}
              aria-current={step === next ? "step" : undefined}
            >
              <Mark size={22} aria-hidden="true" />
              <div>
                <h3>
                  {step.title}
                  {step.done && <span className="sr-only"> (done)</span>}
                </h3>
                {step.detail && <p className="fine">{step.detail}</p>}
              </div>
              {step.href &&
                (step.slackConsent ? (
                  <form method="post" action={step.href}>
                    <button className={look} name="channel_learning" value="allow" type="submit">
                      {step.action}
                    </button>
                  </form>
                ) : (
                  <a className={look} href={step.href}>
                    {step.action}
                  </a>
                ))}
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

function Installed({
  rows,
}: {
  readonly rows: readonly {
    readonly id: string;
    readonly name: string;
    readonly at: number;
    readonly lastEventAt?: number | null;
  }[];
}) {
  return (
    <ul className="list">
      {rows.map(({ id, name, at, lastEventAt }) => (
        <li key={id} className="item">
          <strong>{name}</strong>
          {lastEventAt !== undefined && (
            <span className="fine">
              {lastEventAt === null
                ? "No events received yet"
                : `Last event received ${dayAndTime(lastEventAt)} UTC`}
            </span>
          )}
          <span className="fine item-end">Added {fullDay(at)}</span>
        </li>
      ))}
    </ul>
  );
}

function Installations({ active }: { readonly active: ActiveOrg }) {
  const { workspaces, github, canInstall } = active;
  return (
    <>
      {workspaces.length > 0 && (
        <Panel id="workspaces" title="Slack workspaces">
          <Installed
            rows={workspaces.map(({ teamId, teamName, installedAt }) => ({
              id: teamId,
              name: teamName ?? teamId,
              at: installedAt,
            }))}
          />
        </Panel>
      )}
      {github && (
        <Panel
          id="github"
          title="GitHub"
          aside={canInstall && <a href="/github/install">Connect GitHub</a>}
        >
          {github.length ? (
            <Installed
              rows={github.map(({ installationId, accountLogin, linkedAt, lastEventAt }) => ({
                id: String(installationId),
                name: accountLogin,
                at: linkedAt,
                lastEventAt,
              }))}
            />
          ) : (
            <Empty>Connect GitHub to let Carl open pull requests from Slack.</Empty>
          )}
        </Panel>
      )}
    </>
  );
}

type Data = Route.ComponentProps["loaderData"];

function Credits({
  active: { credits, plan, ownKey },
  mode,
  team,
}: {
  readonly active: ActiveOrg;
  readonly mode: "credits" | "own" | undefined;
  readonly team: string | undefined;
}) {
  const own = mode === "own" || (mode === undefined && ownKey);
  const link = (
    <WorkspaceLink to="/app/billing#credits" team={team}>
      {own ? "Billing" : "Add credits"}
    </WorkspaceLink>
  );
  return (
    <Panel id="credits" title={own ? "AI and billing" : "Credits left"} aside={link}>
      <div className="panel-body">
        {own ? (
          <>
            <p className="figure">Your own key</p>
            <p className="fine">Your provider bills you for AI usage directly.</p>
          </>
        ) : (
          <>
            <p className="balance" title={formatUsd(credits.total)}>
              {balanceUsd(credits.total)}
            </p>
            {plan.state === "active" && (
              <Meter
                label="Included credits left"
                value={credits.included}
                max={Number(PLAN_INCLUDED_CREDITS)}
                remaining
              />
            )}
            <p className="fine">
              {balanceUsd(credits.included)} of {wholeDollars(PLAN_INCLUDED_CREDITS)} included this
              month
              {plan.state === "active" &&
                plan.periodEnd !== null &&
                `, ${plan.cancelsAtPeriodEnd ? "ends" : "resets"} ${shortDay(plan.periodEnd)}`}
              . Plus {balanceUsd(credits.purchased)} bought, which never expires.
            </p>
          </>
        )}
      </div>
    </Panel>
  );
}

const planState = { active: "Active", inactive: "Paused", none: "Not started" };

function Stats({ data }: { readonly data: Data }) {
  const { active, overview, team } = data;
  if (!active) return null;
  const { plan } = active;
  const { spend } = overview;
  const ending = plan.state === "active" && plan.cancelsAtPeriodEnd;
  const stats = [
    {
      label: "Your spend",
      to: "/app/limits",
      Icon: Gauge,
      value: spend && formatUsd(spend.spent),
      note: spend?.limit === undefined ? "this month" : `of ${formatUsd(spend.limit)} this month`,
    },
    {
      label: "Connections",
      to: "/app/connections",
      Icon: Plug,
      value: overview.connections,
      note: "working now",
    },
    {
      label: "Scheduled tasks",
      to: "/app/schedules",
      Icon: CalendarClock,
      value: overview.schedules,
      note: "active",
    },
    {
      label: "Plan",
      to: "/app/billing#plan",
      Icon: CreditCard,
      value: ending ? "Ending" : planState[plan.state],
      note:
        plan.state === "active" && plan.periodEnd !== null
          ? `${ending ? "ends" : "renews"} ${shortDay(plan.periodEnd)}`
          : undefined,
    },
  ];
  return (
    <dl className="stats">
      {stats.map(({ label, to, Icon, value, note }) => (
        <div className="panel stat" key={label}>
          <dt>
            <Icon size={16} aria-hidden="true" />
            <WorkspaceLink to={to} team={team}>
              {label}
            </WorkspaceLink>
          </dt>
          <dd>
            <span className="figure">{value ?? "–"}</span>
            <span className="fine">{value === undefined ? "Unavailable" : note}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Receipts({ receipts }: { readonly receipts: NonNullable<Data["overview"]["receipts"]> }) {
  return (
    <Panel id="receipts" title="Your recent tasks" help="What each one cost. Only you see yours.">
      {receipts.length ? (
        <ul className="list">
          {receipts.map((receipt) => {
            const { lines, total } = receiptLines(receipt);
            return (
              <li key={receipt.taskId}>
                <details className="fold">
                  <summary>
                    <ChevronRight size={16} aria-hidden="true" />
                    <time dateTime={new Date(receipt.at).toISOString()}>
                      {dayAndTime(receipt.at)} UTC
                    </time>
                    <span className="item-end">
                      <span className={receipt.pending ? "fine" : "sr-only"}>{total.label} </span>
                      <strong>{total.value}</strong>
                    </span>
                  </summary>
                  <div className="fold-body">
                    <ReceiptLines lines={lines} />
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty>Ask Carl to run a task in Slack to get your first receipt.</Empty>
      )}
    </Panel>
  );
}

export default function Dashboard({ loaderData }: Pick<Route.ComponentProps, "loaderData">) {
  const { active, error, installed, github, slackUrl, team, overview, history } = loaderData;
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (["#plan", "#credits", "#auto-top-up"].includes(hash)) {
      void navigate(`/app/billing${search}${hash}`, { replace: true });
    }
  }, [hash, search, navigate]);
  return (
    <>
      <PageTitle title="Overview">How Carl is doing in your workspace.</PageTitle>
      {installed && (
        <div className="alert ok row spread">
          <span role="status">Slack workspace connected.</span>
          {slackUrl && (
            <a className="btn" href={slackUrl}>
              Open Carl in Slack
            </a>
          )}
        </div>
      )}
      {error && errors.has(error) && (
        <p className="alert danger" role="alert">
          {errors.get(error)}
        </p>
      )}
      {github && active?.github && (
        <p className="alert ok" role="status">
          GitHub installation connected.
        </p>
      )}

      {active ? (
        <>
          <SetupChecklist {...active} team={team} />
          <Notice>{overview.notice}</Notice>
          {active.workspaces.length > 0 && (
            <>
              <div className="split lead">
                <Credits active={active} mode={overview.mode} team={team} />
                {history && (
                  <Panel
                    id="spend"
                    title="Carl charges, last 30 days"
                    aside={
                      <WorkspaceLink to="/app/usage" team={team}>
                        See usage
                      </WorkspaceLink>
                    }
                  >
                    <div className="panel-body">
                      <UsageChart {...history} height={110} />
                    </div>
                  </Panel>
                )}
              </div>
              <Stats data={loaderData} />
            </>
          )}
          {(active.workspaces.length > 0 || Boolean(active.github?.length)) && (
            <div className="split">
              {overview.receipts && <Receipts receipts={overview.receipts} />}
              <div className="stack">
                <Installations active={active} />
              </div>
            </div>
          )}
        </>
      ) : (
        <Notice>Your session has no active organization. Sign out and sign in again.</Notice>
      )}
    </>
  );
}
