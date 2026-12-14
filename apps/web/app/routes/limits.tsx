import { formatUsd } from "@carl/core";
import type { HomeState } from "@carl/slack";
import {
  Meter,
  Notice,
  PageTitle,
  Panel,
  SaveButton,
  Setting,
  SettingsForm,
  Toast,
  askAdmin,
} from "../dashboard-ui.js";
import type { Route } from "./+types/limits.js";

export { action, loader } from "../settings-route.js";

type Spend = HomeState["spend"];
type WorkspaceSpend = NonNullable<Spend["workspace"]>;

function YourSpend({ member }: { readonly member: Spend["member"] }) {
  return (
    <Panel id="your-spend" title="Your spend this month">
      <div className="panel-body">
        <p className="figure">{formatUsd(member.spent)}</p>
        {member.limit === undefined ? (
          <p className="fine">No monthly limit</p>
        ) : (
          <>
            <Meter label="Limit used" value={member.spent} max={member.limit} />
            <p className="fine">
              {member.remaining !== undefined && `${formatUsd(member.remaining)} left of `}
              {formatUsd(member.limit)}
            </p>
          </>
        )}
      </div>
    </Panel>
  );
}

function Overrides({
  overrides,
  team,
}: {
  readonly overrides: WorkspaceSpend["overrides"];
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="member-overrides"
      title="Member overrides"
      help="Give one person a different limit from everyone else."
    >
      {overrides.length > 0 && (
        <ul className="list">
          {overrides.map(({ memberId, limit }) => (
            <li key={memberId} className="item">
              <span className="chip">{memberId}</span>
              <span className="item-end">{formatUsd(limit)} a month</span>
              <SettingsForm team={team} kind="member-limit" className="">
                <input type="hidden" name="member" value={memberId} />
                <button className="btn small" type="submit" name="amount" value="none">
                  Remove<span className="sr-only"> the override for {memberId}</span>
                </button>
              </SettingsForm>
            </li>
          ))}
        </ul>
      )}
      <div className="panel-body">
        <SettingsForm team={team} kind="member-limit" className="add-override" once>
          <label className="labelled">
            Slack member ID
            <input className="field" name="member" required placeholder="U07ABC1234" />
          </label>
          <label className="labelled">
            Monthly limit in dollars
            <input
              className="field"
              name="amount"
              required
              inputMode="decimal"
              maxLength={24}
              placeholder="50"
            />
          </label>
          <SaveButton>Set limit</SaveButton>
        </SettingsForm>
        <p className="fine">
          To find an ID, open the person’s Slack profile, then More, then Copy member ID.
        </p>
      </div>
    </Panel>
  );
}

export default function Limits({ loaderData, actionData }: Route.ComponentProps) {
  const { team, settings, notice } = loaderData;
  const member = settings?.spend.member;
  const workspace = settings?.spend.workspace;
  const setting = workspace?.defaultLimit.setting;
  const effective = workspace?.defaultLimit.effective;
  const initial = setting?.kind === "limit" ? formatUsd(setting.amount) : setting?.kind;
  return (
    <>
      <PageTitle title="Spend limits">
        Track this month’s spend and set limits for workspace members.
      </PageTitle>
      <Notice>{notice}</Notice>
      {member && !workspace && <p className="fine">{askAdmin}</p>}
      {member && (
        <div className="split">
          <YourSpend member={member} />
          {workspace && (
            <Panel id="workspace-spend" title="Workspace spend this month">
              <div className="panel-body">
                <p className="figure">{formatUsd(workspace.month.total)}</p>
                <p className="fine">Everyone’s Carl charges in this workspace.</p>
              </div>
            </Panel>
          )}
        </div>
      )}
      {workspace && (
        <>
          <div className="panel">
            <Setting
              id="default-limit"
              label="Default member limit"
              help={`Applies to everyone without an override. Now: ${effective === undefined ? "no limit" : `${formatUsd(effective)} a month`}.`}
            >
              <SettingsForm key={initial} team={team} kind="default-limit" className="inline-form">
                <input
                  className="field"
                  aria-labelledby="default-limit"
                  aria-describedby="default-limit-help"
                  name="amount"
                  defaultValue={initial}
                  required
                  maxLength={24}
                />
                <SaveButton />
              </SettingsForm>
              <p className="fine" id="default-limit-help">
                A dollar amount up to $100,000, “none” for no limit, or “inherit” for Carl’s
                configured default.
              </p>
            </Setting>
          </div>
          <Overrides overrides={workspace.overrides} team={team} />
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
