import { formatUsd } from "@carl/core";
import { receiptLines } from "@carl/slack";
import { ChevronRight } from "lucide-react";
import { usagePage } from "../../src/page-data.js";
import { nowContext, servicesContext } from "../context.js";
import { Badge, Empty, PageTitle, Panel, WorkspaceLink } from "../dashboard-ui.js";
import { dayAndTime, fullDay, monthAndYear, pastYear } from "../dates.js";
import { ReceiptLines } from "../receipt-lines.js";
import { UsageChart } from "../usage-chart.js";
import { useRouteLoaderData } from "react-router";
import type { loader as layout } from "./app-layout.js";
import type { Route } from "./+types/usage.js";

const kinds = {
  topup: "Top-up",
  grant: "Monthly credits",
  expire: "Monthly credits expired",
  refund: "Refund",
};

export function loader({ request, context }: Route.LoaderArgs) {
  return usagePage(request, context.get(servicesContext)(), context.get(nowContext));
}

export default function Usage({ loaderData }: Route.ComponentProps) {
  const { items, older, newer, ...history } = loaderData;
  // The chart ends today in UTC, so the server and the browser list the same months.
  const today = history.daily.at(-1)?.date;
  const team = useRouteLoaderData<typeof layout>("routes/app-layout")?.team;
  return (
    <>
      <PageTitle title="Usage">What Carl charged your organization, task by task.</PageTitle>
      <Panel
        id="daily"
        title="Last 30 days"
        help="Settled charges by UTC date. With your own key, your provider bills you separately."
      >
        <div className="panel-body">
          <UsageChart {...history} />
          <details>
            <summary className="fine">Show every day</summary>
            <div className="daily-table" role="region" aria-label="Daily charges" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col" className="num">
                      Charge
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {history.daily.toReversed().map(({ date, amount }) => (
                    <tr key={date}>
                      <td>{fullDay(date)}</td>
                      <td className="num">{formatUsd(amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </Panel>
      <Panel
        id="history"
        title="History"
        aside={
          today && (
            <form className="export" action="/app/usage.csv">
              <select className="field" name="month" aria-label="Month to download">
                {pastYear(today).map((month) => (
                  <option key={month} value={month}>
                    {monthAndYear(month)}
                  </option>
                ))}
              </select>
              <button className="btn small" type="submit">
                Download CSV
              </button>
            </form>
          )
        }
      >
        {items.length ? (
          <ul className="list">
            {items.map((item) => {
              const receipt = item.type === "task" ? receiptLines(item.receipt) : undefined;
              const when = (
                <time className="fine" dateTime={new Date(item.at).toISOString()}>
                  {dayAndTime(item.at)} UTC
                </time>
              );
              return (
                <li key={`${item.type}-${item.id}`}>
                  {receipt ? (
                    <details className="fold">
                      <summary>
                        <ChevronRight size={16} aria-hidden="true" />
                        Task {when}
                        <strong className="item-end">{receipt.total.value}</strong>
                      </summary>
                      <div className="fold-body">
                        <ReceiptLines lines={receipt.lines} />
                      </div>
                    </details>
                  ) : (
                    item.type !== "task" && (
                      <div className="item credit">
                        <Badge tone={item.type === "topup" || item.type === "grant" ? "ok" : ""}>
                          {kinds[item.type]}
                        </Badge>
                        {when}
                        <strong className="item-end">{formatUsd(item.amount)}</strong>
                      </div>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty>Run a task in Slack or add credits to see activity here.</Empty>
        )}
        {(newer ?? older) && (
          <div className="pager">
            {newer && (
              <WorkspaceLink to={`/app/usage${newer}`} team={team} className="btn small">
                Newer
              </WorkspaceLink>
            )}
            {older && (
              <WorkspaceLink to={`/app/usage${older}`} team={team} className="btn small">
                Older
              </WorkspaceLink>
            )}
          </div>
        )}
      </Panel>
    </>
  );
}
