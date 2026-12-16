import { auditFilter } from "@carl/core";
import type { AuditFilter } from "@carl/core";
import { Link } from "react-router";
import { auditPage } from "../../src/audit.js";
import { servicesContext } from "../context.js";
import { dashboardLink } from "../dashboard-link.js";
import { Empty, Notice, PageTitle } from "../dashboard-ui.js";
import { dayAndTime } from "../dates.js";
import type { Route } from "./+types/activity-log.js";

export function loader({ request, context }: Pick<Route.LoaderArgs, "request" | "context">) {
  return auditPage(request, context.get(servicesContext)());
}

const labels = {
  all: "All events",
  approvals: "Approvals",
  settings: "Settings",
  spend: "Spend",
} satisfies Record<AuditFilter, string>;

export default function ActivityLog({ loaderData }: Pick<Route.ComponentProps, "loaderData">) {
  const { filter, notice, rows, team } = loaderData;
  return (
    <>
      <PageTitle title="Activity log">Recent workspace events. Times are in UTC.</PageTitle>
      <Notice>{notice}</Notice>
      {rows && (
        <>
          <nav className="inline-form audit-filters" aria-label="Filter activity log">
            {auditFilter.options.map((type) => (
              <Link
                key={type}
                className={type === filter ? "btn accent" : "btn"}
                aria-current={type === filter ? "page" : undefined}
                to={dashboardLink(`/app/activity-log?type=${type}`, team)}
              >
                {labels[type]}
              </Link>
            ))}
          </nav>
          <section className="panel table-scroll" aria-label="Activity log entries">
            {rows.length ? (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Event</th>
                    <th scope="col">Thread</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ id, at, summary, link }) => (
                    <tr key={id}>
                      <td className="when">
                        <time dateTime={new Date(at).toISOString()}>{dayAndTime(at)}</time>
                      </td>
                      <td>{summary}</td>
                      <td>{link && <a href={link}>Open in Slack</a>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Empty>No recent events for this filter.</Empty>
            )}
          </section>
        </>
      )}
    </>
  );
}
