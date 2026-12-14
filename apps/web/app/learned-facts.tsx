import type { SlackNames } from "@carl/slack";
import { Form } from "react-router";
import { learnedSearchLimit } from "../src/connections-binding.js";
import type { LearnedFacts } from "../src/connections-binding.js";
import { Confirm, Empty, Panel, SettingsForm, TeamField, WorkspaceLink } from "./dashboard-ui.js";
import { fullDay } from "./dates.js";

export function LearnedFactsPanel({
  learned: { facts, more },
  names,
  query,
  team,
}: {
  readonly learned: LearnedFacts;
  readonly names: SlackNames | undefined;
  readonly query: string;
  readonly team: string | undefined;
}) {
  const channels = new Map(names?.names.map(({ id, name }) => [id, `#${name}`]));
  return (
    <Panel
      id="learned-facts"
      title="Learned from channels"
      help={
        more
          ? `Showing the ${String(facts.length)} newest results. Search to find older facts.`
          : "Carl picks these up from the public channels he’s in and uses them to answer questions."
      }
    >
      <div className="panel-body">
        {/* Posted, so the words someone searches for never reach the page URL or analytics. */}
        <Form method="post" preventScrollReset className="inline-form">
          <TeamField team={team} />
          <input type="hidden" name="kind" value="search-learned-facts" />
          <input
            key={query}
            type="search"
            className="field"
            name="query"
            aria-label="Search learned facts"
            placeholder="Search learned facts"
            defaultValue={query}
            maxLength={learnedSearchLimit}
          />
          <button className="btn" type="submit">
            Search
          </button>
          {query && (
            <WorkspaceLink to="/app/memory" team={team} className="linkbtn">
              Clear
            </WorkspaceLink>
          )}
        </Form>
      </div>
      {facts.length ? (
        <ul className="list">
          {facts.map(({ id, text, channel, permalink, observed_at }) => {
            const name = channels.get(channel);
            return (
              <li className="learned-fact" key={id}>
                <p>{text}</p>
                <div className="row fine">
                  {name && <span className="chip">{name}</span>}
                  <time dateTime={new Date(observed_at).toISOString()}>{fullDay(observed_at)}</time>
                  {permalink.startsWith("https://") && <a href={permalink}>Open in Slack</a>}
                </div>
                <SettingsForm team={team} kind="forget-learned-fact">
                  <input type="hidden" name="id" value={id} />
                  <input type="hidden" name="query" value={query} />
                  <Confirm label="Forget" message="Ask Carl to forget this fact?" />
                </SettingsForm>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty>
          {query ? "No learned facts match your search." : "Carl hasn’t learned any facts yet."}
        </Empty>
      )}
    </Panel>
  );
}
