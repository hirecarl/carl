import { pagesAction, pagesPage } from "../../src/pages.js";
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
} from "../dashboard-ui.js";
import { fullDay as day } from "../dates.js";
import type { Route } from "./+types/pages.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return pagesPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return pagesAction(request, context.get(servicesContext)());
}

type Overview = NonNullable<Route.ComponentProps["loaderData"]["overview"]>;

function Row({
  page,
  team,
}: {
  readonly page: Overview["pages"][number];
  readonly team: string | undefined;
}) {
  const { id, title, link, owner, own } = page;
  const form = { team, className: "inline-form" };
  const audience = page.public
    ? "Anyone with the link can open it."
    : page.members
      ? "Workspace members can open it."
      : "Only its owner can open it.";
  return (
    <li className="item">
      <div className="item-main">
        {title === null ? "Private page" : <a href={link}>{title}</a>}
        <p className="fine">
          {`${own ? "Yours" : `Belongs to ${owner}`}. ID ${id}, version ${String(page.latest)}. ${audience} Updated ${day(page.updatedAt)}, deleted on ${day(page.expiresAt)}.`}
        </p>
      </div>
      {page.public && <Badge tone="warn">Public</Badge>}
      {page.public && (
        <SettingsForm {...form} kind="stop_public">
          <input type="hidden" name="id" value={id} />
          <button type="submit" className="btn small">
            End public access
          </button>
        </SettingsForm>
      )}
      {(page.public || page.members) && (
        <SettingsForm {...form} kind="make_private">
          <input type="hidden" name="id" value={id} />
          <button type="submit" className="btn small">
            Make private
          </button>
        </SettingsForm>
      )}
      <SettingsForm {...form} kind="delete">
        <input type="hidden" name="id" value={id} />
        <Confirm
          label="Delete"
          message="This deletes every version and the link stops working. You can’t undo this."
        />
      </SettingsForm>
    </li>
  );
}

export default function PagesPage({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, overview, notice } = loaderData;
  return (
    <>
      <PageTitle title="Pages">
        Web pages Carl published. To make, change or share one, ask Carl in Slack.
      </PageTitle>
      <Notice>{notice}</Notice>
      {overview && (
        <>
          <Panel id="pages" title={overview.admin ? "Pages in this workspace" : "Your pages"}>
            {overview.pages.length ? (
              <ul className="list">
                {overview.pages.map((page) => (
                  <Row key={page.id} page={page} team={team} />
                ))}
              </ul>
            ) : (
              <Empty>No pages yet. Ask Carl in Slack to make one.</Empty>
            )}
          </Panel>
          {overview.admin && (
            <Panel
              id="public"
              title="Public links"
              help="Off until you turn it on. A member still has to approve each public page in Slack. Turning it off ends public access to every page at once."
            >
              <div className="panel-body">
                <SettingsForm team={team} kind="public">
                  <input type="hidden" name="enabled" value={overview.publicLinks ? "off" : "on"} />
                  <button type="submit" className="btn">
                    {overview.publicLinks ? "Turn off public links" : "Turn on public links"}
                  </button>
                </SettingsForm>
              </div>
            </Panel>
          )}
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
