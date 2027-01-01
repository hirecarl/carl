import { escapeSlack } from "../escape.js";
import { SCHEDULE_ACTIONS } from "./ids.js";
import { button, context, divider, header, section } from "./blocks.js";
import type { ScheduleHome, SchedulesHome } from "./types.js";
import type { HomeSection } from "./view.js";

/** App Home lists this many; `schedules` in a DM lists the rest. */
export const MAX_HOME_SCHEDULES = 5;
const maxText = 200;

const status = { active: "Active", paused: "Paused", done: "Complete" };
const outcome = {
  done: "complete",
  waiting: "waiting for approval",
  failed: "failed",
  limited: "limit reached",
};

const short = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return escapeSlack(line.length > maxText ? `${line.slice(0, maxText - 1)}…` : line);
};

function row(item: ScheduleHome) {
  const { id, prompt, schedule, next, last } = item;
  const text = [
    `*${short(prompt)}*`,
    `${status[item.status]} · ${short(schedule)}`,
    next ? `Next ${next}` : "No next run",
    last ? `Last: ${outcome[last]}` : "No runs yet.",
  ].join("\n");
  if (item.status === "done") return section(text);
  const action =
    item.status === "active"
      ? button("Pause", SCHEDULE_ACTIONS.pause, id)
      : button("Resume", SCHEDULE_ACTIONS.resume, id);
  return section(text, action);
}

/** The member's own scheduled tasks. Nobody else's are ever passed in. */
export function schedulesSection({ items, total }: SchedulesHome): HomeSection {
  const shown = items.slice(0, MAX_HOME_SCHEDULES);
  return [
    divider,
    header("Your scheduled tasks"),
    ...(shown.length
      ? shown.map(row)
      : [section("No scheduled tasks yet. Ask me in Slack to add one.")]),
    ...(total > shown.length
      ? [
          context(
            `Showing ${String(shown.length)} of ${String(total)}. Send me \`schedules\` in a DM to see them all.`,
          ),
        ]
      : []),
  ];
}
