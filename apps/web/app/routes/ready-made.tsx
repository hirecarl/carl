import { ArrowLeft, ChevronRight, MessageSquareText, PencilLine } from "lucide-react";
import { readyMadePage } from "../../src/new-task.js";
import { servicesContext } from "../context.js";
import { Badge, Notice, PageTitle, WorkspaceLink } from "../dashboard-ui.js";
import { ServiceLogo } from "../service-logo.js";
import type { Route } from "./+types/ready-made.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return readyMadePage(request, context.get(servicesContext)());
}

type Task = NonNullable<Route.ComponentProps["loaderData"]["tasks"]>[number];

/** "Linear", "Linear or Asana", "Linear, Asana or ClickUp". */
function either(names: readonly string[]) {
  return new Intl.ListFormat("en", { type: "disjunction" }).format(names);
}

function TaskCard({ task, team }: { readonly task: Task; readonly team: string | undefined }) {
  const { id, title, about, tools, ready } = task;
  return (
    <li className="panel service task-card">
      <div className="task-tools">
        {tools.length ? (
          tools.map(({ preset, name }) => <ServiceLogo key={preset} preset={preset} name={name} />)
        ) : (
          <span className="service-logo lettered">
            <MessageSquareText size={19} aria-hidden="true" />
          </span>
        )}
      </div>
      <div>
        <h2>
          <WorkspaceLink to={`/app/schedules/new/${id}`} team={team} className="cover">
            {title}
          </WorkspaceLink>
        </h2>
        <p className="fine">{about}</p>
      </div>
      {ready ? (
        <Badge tone="ok">Ready to turn on</Badge>
      ) : (
        <span className="fine">Needs {either(tools.map(({ name }) => name))}</span>
      )}
    </li>
  );
}

export default function ReadyMade({ loaderData }: Route.ComponentProps) {
  const { team, tasks, notice } = loaderData;
  return (
    <>
      <WorkspaceLink to="/app/schedules" team={team} className="back">
        <ArrowLeft size={16} aria-hidden="true" />
        Scheduled tasks
      </WorkspaceLink>
      <PageTitle title="Add a task">
        Pick something for Carl to do on repeat. You can change the details before turning it on.
      </PageTitle>
      <Notice>{notice}</Notice>
      {tasks && (
        <>
          <div className="panel">
            <div className="item own-task">
              <span className="service-logo lettered">
                <PencilLine size={18} aria-hidden="true" />
              </span>
              <div className="item-main">
                <h2>
                  <WorkspaceLink to="/app/schedules/new/own" team={team} className="cover">
                    Write your own
                  </WorkspaceLink>
                </h2>
                <span className="fine">Describe it in your own words.</span>
              </div>
              <ChevronRight size={17} aria-hidden="true" />
            </div>
          </div>
          <ul className="services" aria-label="Ready-made tasks">
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} team={team} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
