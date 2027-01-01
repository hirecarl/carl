import { planBlocksWipe, wipeBillingNotes, wipeDeletes, wipeKeeps } from "@carl/core";
import type { WipePreview } from "@carl/core";
import { Form, Link } from "react-router";
import { wipeAction, wipePage } from "../../src/wipe.js";
import { servicesContext } from "../context.js";
import { dashboardLink } from "../dashboard-link.js";
import { Notice, PageTitle } from "../dashboard-ui.js";
import { dayAndTime } from "../dates.js";
import type { Route } from "./+types/delete-workspace.js";

export function loader({ request, context }: Pick<Route.LoaderArgs, "request" | "context">) {
  return wipePage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return wipeAction(request, context.get(servicesContext)());
}

function Lines({ title, lines }: { readonly title: string; readonly lines: readonly string[] }) {
  return (
    <>
      <h2>{title}</h2>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

function Confirm({ preview, team }: { readonly preview: WipePreview; readonly team: string }) {
  const { pending, billing, name, counts } = preview;
  if (pending?.started)
    return <p>Carl is deleting this workspace's data now. This can't be stopped.</p>;
  if (pending)
    return (
      <Form method="post">
        <p>
          Deletion was requested and starts at {dayAndTime(pending.dueAt)} UTC. Until then nothing
          is deleted.
        </p>
        <input type="hidden" name="team" value={team} />
        <input type="hidden" name="kind" value="cancel" />
        <button className="btn accent" type="submit">
          Keep this workspace's data
        </button>
      </Form>
    );
  return (
    <>
      <p>
        Now: {counts.schedules} scheduled tasks, {counts.connections} connections, {counts.skills}{" "}
        skills, {counts.facts} saved facts, {counts.events} log entries and {counts.threads}{" "}
        threads.
      </p>
      {wipeBillingNotes(billing).map((note) => (
        <p key={note}>{note}</p>
      ))}
      {planBlocksWipe(billing) ? (
        <Link className="btn" to={dashboardLink("/app/billing", team)}>
          Go to Billing
        </Link>
      ) : (
        <Form method="post" className="inline-form">
          <input type="hidden" name="team" value={team} />
          <input type="hidden" name="kind" value="delete" />
          <label>
            Type <strong>{name}</strong> to confirm{" "}
            <input className="field" name="name" autoComplete="off" required />
          </label>
          <button className="btn" type="submit">
            Delete all data in 24 hours
          </button>
        </Form>
      )}
    </>
  );
}

export default function DeleteWorkspace({ loaderData, actionData }: Route.ComponentProps) {
  const { preview, team, notice } = loaderData;
  return (
    <>
      <PageTitle title="Delete workspace data">
        Delete everything Carl stores about this Slack workspace. It can't be undone.
      </PageTitle>
      <Notice>{actionData && "notice" in actionData ? actionData.notice : notice}</Notice>
      {preview && team && (
        <section className="panel">
          <Lines title="Deleted" lines={wipeDeletes} />
          <Lines title="Kept" lines={wipeKeeps.hosted} />
          <p>
            Carl is also removed from this Slack workspace. You can add it again and start from
            scratch.
          </p>
          <Confirm preview={preview} team={team} />
        </section>
      )}
    </>
  );
}
