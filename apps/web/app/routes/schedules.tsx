import { formatLocal, formatUsd, microUsd, modelOptionValue } from "@carl/core";
import {
  ChevronRight,
  Clock,
  Cpu,
  MessageSquareText,
  Pause,
  Play,
  Plug,
  Plus,
  Repeat,
} from "lucide-react";
import { schedulesAction, schedulesPage } from "../../src/dashboard-settings.js";
import type { DashboardSchedule } from "../../src/connections-binding.js";
import { servicesContext } from "../context.js";
import {
  Badge,
  Confirm,
  Empty,
  Notice,
  PageTitle,
  Panel,
  SettingsForm,
  Toast,
  WorkspaceLink,
} from "../dashboard-ui.js";
import type { Route } from "./+types/schedules.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return schedulesPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return schedulesAction(request, context.get(servicesContext)());
}

const status = { active: "Active", paused: "Paused", done: "Complete", deleted: "Deleted" };
const triggers = {
  timer: "Timer",
  manual: "Manual",
  webhook: "Webhook",
  github: "GitHub",
  slack: "Slack message",
  test: "Test",
};
const outcome = {
  done: "Complete",
  waiting: "Waiting for approval",
  failed: "Failed",
  limited: "Limit reached",
};

const tones = { done: "ok", waiting: "warn", failed: "danger", limited: "warn" } as const;

function Runs({ runs, tz }: { readonly runs: DashboardSchedule["runs"]; readonly tz: string }) {
  const [last] = runs;
  if (!last) return <p className="fine">No runs yet.</p>;
  return (
    <details className="fold">
      <summary>
        <ChevronRight size={16} aria-hidden="true" />
        <span>Recent runs</span>
        <Badge tone={tones[last.outcome]}>Last: {outcome[last.outcome].toLowerCase()}</Badge>
      </summary>
      <div className="fold-body table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Trigger</th>
              <th scope="col">Result</th>
              <th scope="col" className="num">
                Cost
              </th>
              <th scope="col">
                <span className="sr-only">Thread</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run, index) => (
              <tr key={`${String(run.occurrence)}-${run.trigger}-${String(index)}`}>
                <td className="when">{formatLocal(run.occurrence, tz)}</td>
                <td>{triggers[run.trigger]}</td>
                <td>
                  <Badge tone={tones[run.outcome]}>{outcome[run.outcome]}</Badge>
                  {run.reason && <div className="fine">{run.reason}</div>}
                </td>
                <td className="num">{formatUsd(microUsd(run.cost))}</td>
                <td>
                  {run.permalink?.startsWith("https://") && (
                    <a href={run.permalink}>Open in Slack</a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function ScheduleCard({
  task,
  team,
}: {
  readonly task: DashboardSchedule;
  readonly team: string | undefined;
}) {
  const { id, tz, runs, nextFireAt, connections = [] } = task;
  return (
    <Panel
      id={`schedule-${id}`}
      title={task.prompt}
      aside={<Badge tone={task.status === "active" ? "ok" : ""}>{status[task.status]}</Badge>}
    >
      <div className="panel-body">
        <ul className="facts">
          <li>
            <Repeat size={15} aria-hidden="true" />
            {task.schedule}
          </li>
          <li>
            <Clock size={15} aria-hidden="true" />
            {nextFireAt === null ? "No next run" : `Next ${formatLocal(nextFireAt, tz)}`}
          </li>
          <li>
            <Cpu size={15} aria-hidden="true" />
            {task.model ? modelOptionValue(task.model) : "Workspace default model"}
          </li>
          {connections.length > 0 && (
            <li>
              <Plug size={15} aria-hidden="true" />
              {connections.join(", ")}
            </li>
          )}
        </ul>
        <SettingsForm team={team} className="row">
          <input type="hidden" name="scheduleId" value={id} />
          {task.status !== "paused" && (
            <button className="btn small" type="submit" name="action" value="run">
              <Play size={14} aria-hidden="true" />
              Run now
            </button>
          )}
          {task.status === "active" && (
            <button className="btn small" type="submit" name="action" value="pause">
              <Pause size={14} aria-hidden="true" />
              Pause
            </button>
          )}
          {task.status === "paused" && (
            <button className="btn small" type="submit" name="action" value="resume">
              <Play size={14} aria-hidden="true" />
              Resume
            </button>
          )}
        </SettingsForm>
        <Runs runs={runs} tz={tz} />
        <SettingsForm team={team}>
          <input type="hidden" name="scheduleId" value={id} />
          <input type="hidden" name="action" value="delete" />
          <Confirm label="Delete task" message="Delete this task and cancel its future runs?" />
        </SettingsForm>
      </div>
    </Panel>
  );
}

export default function Schedules({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, schedules, added, notice } = loaderData;
  return (
    <>
      <PageTitle title="Scheduled tasks">Work Carl repeats for you.</PageTitle>
      <Notice>{notice}</Notice>
      {added && (
        <Notice>
          Your task is on.
          {added.nextFireAt !== null && ` First run ${formatLocal(added.nextFireAt, added.tz)}.`} To
          see a result sooner, use Run now.
        </Notice>
      )}
      {schedules && (
        <>
          <div>
            <WorkspaceLink to="/app/schedules/new" team={team} className="btn accent">
              <Plus size={16} aria-hidden="true" />
              Add a task
            </WorkspaceLink>
          </div>
          {schedules.length ? (
            schedules.map((task) => <ScheduleCard key={task.id} task={task} team={team} />)
          ) : (
            <div className="panel">
              <Empty>No scheduled tasks yet. Add one, or ask Carl in Slack.</Empty>
            </div>
          )}
          <p className="hint">
            <MessageSquareText size={16} aria-hidden="true" />
            <span>
              You can also write <code>@Carl every weekday at 9am summarize open issues</code> in
              Slack, then confirm in the thread.
            </span>
          </p>
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
