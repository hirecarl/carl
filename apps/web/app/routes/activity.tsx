import { formatUsd } from "@carl/core";
import { Link } from "react-router";
import { activityPage } from "../../src/activity.js";
import { servicesContext } from "../context.js";
import { dashboardLink } from "../dashboard-link.js";
import { Badge, Empty, Notice, PageTitle, Panel } from "../dashboard-ui.js";
import { dayAndTime, fullDay, timeOfDay } from "../dates.js";
import type { Route } from "./+types/activity.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return activityPage(request, context.get(servicesContext)());
}

type Row = NonNullable<Route.ComponentProps["loaderData"]["rows"]>[number];

const badges = {
  running: ["Working", ""],
  waiting: ["Waiting for you", "warn"],
  done: ["Done", "ok"],
  stopped: ["Stopped", ""],
  limited: ["Limit reached", "warn"],
  failed: ["Didn't finish", "danger"],
  expired: ["Approval expired", ""],
} satisfies Record<Row["status"], [string, "" | "warn" | "ok" | "danger"]>;

function Waiting({ rows }: { readonly rows: readonly Row[] }) {
  if (!rows.length) return null;
  return (
    <Panel id="waiting" title="Waiting for you">
      <ul className="list">
        {rows.map(({ taskId, tool, connection, updatedAt, link }) => (
          <li key={taskId} className="item activity-item">
            <div className="item-main">
              <strong>
                {tool
                  ? `Run ${tool}${connection ? ` in ${connection}` : ""}`
                  : "Review a tool request"}
              </strong>
              <time className="fine" dateTime={new Date(updatedAt).toISOString()}>
                {dayAndTime(updatedAt)}
              </time>
            </div>
            {link && (
              <a className="btn small" href={link}>
                Review in Slack
              </a>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function ActivityItem({ row }: { readonly row: Row }) {
  const [label, tone] = badges[row.status];
  return (
    <li className="item activity-item">
      <div className="item-main">
        <strong>{row.title}</strong>
        <time className="fine" dateTime={new Date(row.startedAt).toISOString()}>
          {timeOfDay(row.startedAt)}
        </time>
      </div>
      <div className="activity-details">
        <Badge tone={tone}>{label}</Badge>
        {row.cost !== undefined && <span className="num">{formatUsd(row.cost)}</span>}
        {row.link && <a href={row.link}>Open in Slack</a>}
      </div>
    </li>
  );
}

function History({ rows }: { readonly rows: readonly Row[] }) {
  const days = new Map<string, Row[]>();
  for (const row of rows) {
    const day = fullDay(row.startedAt);
    const items = days.get(day);
    if (items) items.push(row);
    else days.set(day, [row]);
  }
  return [...days].map(([day, items], index) => (
    <Panel key={day} id={`activity-day-${String(index)}`} title={day}>
      <ul className="list">
        {items.map((item) => (
          <ActivityItem key={item.taskId} row={item} />
        ))}
      </ul>
    </Panel>
  ));
}

export default function Activity({ loaderData }: Route.ComponentProps) {
  const { rows, notice, team, canAudit } = loaderData;
  return (
    <>
      <PageTitle title="Activity">Your recent tasks in Slack.</PageTitle>
      {canAudit && (
        <p>
          <Link to={dashboardLink("/app/activity-log", team)}>View workspace activity log</Link>
        </p>
      )}
      <Notice>{notice}</Notice>
      {rows && (
        <>
          <Waiting rows={rows.filter(({ status }) => status === "waiting")} />
          {rows.length ? (
            <History rows={rows.filter(({ status }) => status !== "waiting")} />
          ) : (
            <div className="panel">
              <Empty>Nothing yet. Ask Carl for something in Slack and it shows up here.</Empty>
            </div>
          )}
          <p className="fine">
            Carl keeps the last 30 days. He records where and when you asked, not what was said.
            Times are in UTC.
          </p>
        </>
      )}
    </>
  );
}
