import {
  describeSchedule,
  formatLocal,
  modelOptionValue,
  parseScheduleTiming,
  reminderPrompt,
  resolveScheduleModel,
  scheduleEditAction,
  schedulePrompt,
} from "@carl/core";
import type { InboundMessage, ModelSpec } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import { sameModel } from "./model-choices.js";
import { scheduleEditTiming, scheduleTimeTrigger } from "./schedule-edits.js";
import {
  confirmSchedulePrompt,
  frequencyLines,
  missingSchedule,
  readProfile,
  routeSchedulePrompt,
  scheduleCodingLines,
  scheduleConnectionLines,
  schedulePromptText,
  scheduleQuote,
} from "./schedule-preview.js";
import type { ScheduleCommands } from "./schedule-preview.js";
import type { DraftOwner, ScheduleEditDraft, ScheduleRecord } from "./schedule-records.js";
import type { z } from "zod";

type EditAction = z.infer<typeof scheduleEditAction>;
type EditPreview = { edit: ScheduleEditDraft["edit"]; lines: string[] } | { error: string };

const unchanged = "Nothing changes.";
const creatorOnly = "Only the schedule's creator can edit it.";

export function parseScheduleEdit(command: string) {
  // The model form has no colon.
  const [, id, taskOrTime, model, value] =
    /^schedule\s+([a-z2-7]{6})\s+(?:(task|time)(?:\s*:\s*|\s+)|(model)\s+)([\s\S]*)$/i.exec(
      command,
    ) ?? [];
  const action = scheduleEditAction.safeParse(
    `set_${(taskOrTime ?? model)?.toLowerCase() ?? ""}`,
  ).data;
  if (id && action && value?.trim()) return { id: id.toLowerCase(), action, value: value.trim() };
}

export function scheduleEditConflict(id: string, reason: "missing" | "forbidden" | "stale") {
  if (reason === "missing") return missingSchedule(id);
  if (reason === "forbidden") return creatorOnly;
  return `Schedule ${id} changed since the preview. Send the edit again.`;
}

export function editedScheduleReply({ id, status, rule }: ScheduleRecord) {
  const saved = `Updated schedule ${id}.`;
  if (status === "paused") return `${saved} It is still paused.`;
  if (rule.kind === "github" || rule.kind === "slack") return saved;
  return `${saved} Use \`schedule run ${id}\` to try it now.`;
}

function timingText(rule: ScheduleRecord["rule"]) {
  return rule.kind === "once"
    ? `${rule.date} at ${rule.time}`
    : escapeSlack(describeSchedule(rule));
}

function modelText(model: ModelSpec | null) {
  return model ? `\`${escapeSlack(modelOptionValue(model))}\`` : "Workspace default";
}

async function previewEdit(
  schedule: ScheduleRecord,
  action: EditAction,
  value: string,
  deps: ScheduleCommands,
): Promise<EditPreview> {
  const { rule, prompt, connectionIds, channelId, creator, model, tz, status } = schedule;
  switch (action) {
    case "set_task": {
      const task =
        rule.kind === "once"
          ? reminderPrompt(creator, value.replace(/^(?:remind\s+me\s+)?to\s+/i, ""))
          : value;
      if (!schedulePrompt.safeParse(task).success)
        return { error: "Give a task of 2,000 characters or fewer, including any reminder text." };
      const route = await routeSchedulePrompt(task, deps);
      if ("error" in route) return route;
      const { connections, personal } = route;
      if (personal && !channelId.startsWith("D"))
        return {
          error: `${escapeSlack(personal.name)} is a private connection. Schedule results must go to your DM with Carl.`,
        };
      const ids = connections.map(({ id }) => id);
      // The same words can name a connection that was replaced since.
      if (task === prompt && ids.join() === connectionIds.join()) return { error: unchanged };
      const removed = connectionIds.filter((id) => !ids.includes(id));
      return {
        edit: { kind: "task", prompt: task, connectionIds: ids },
        lines: [
          `*New task*\n${schedulePromptText(task, rule)}`,
          ...scheduleConnectionLines(connections),
          ...removed.map((id) => `Stops using connection \`${escapeSlack(id)}\`.`),
          ...scheduleCodingLines(task, isEvent(rule)),
        ],
      };
    }
    case "set_time": {
      const trigger = scheduleTimeTrigger(rule);
      if (trigger) return { error: trigger };
      const now = deps.clock();
      const parsed = parseScheduleTiming(value, now, tz);
      if ("error" in parsed) return parsed;
      const updated = parsed.rule;
      if (JSON.stringify(updated) === JSON.stringify(rule)) return { error: unchanged };
      const timing = scheduleEditTiming(schedule, updated, now);
      if ("error" in timing) return timing;
      return {
        edit: { kind: "time", rule: updated },
        lines: [
          `${timingText(rule)} → ${timingText(updated)} (${escapeSlack(tz)}).`,
          status === "paused"
            ? `Next eligible time ${formatLocal(timing.next, tz)}. This schedule stays paused.`
            : `Next run ${formatLocal(timing.next, tz)}.`,
          ...(schedule.endAt !== null && timing.endAt === null
            ? ["This clears the end date."]
            : []),
        ],
      };
    }
    case "set_model": {
      const selected =
        value.toLowerCase() === "default"
          ? { model: null }
          : resolveScheduleModel(value, deps.modelChoices);
      if ("error" in selected) return { error: escapeSlack(selected.error) };
      const updated = selected.model;
      if (updated === model || (updated && model && sameModel(updated, model)))
        return { error: unchanged };
      return {
        edit: { kind: "model", model: updated },
        lines: [`${modelText(model)} → ${modelText(updated)}`],
      };
    }
  }
}

function isEvent(rule: ScheduleRecord["rule"]) {
  return rule.kind === "github" || rule.kind === "slack" || rule.kind === "watch";
}

export async function draftScheduleEdit(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  action: EditAction,
  text: string | undefined,
) {
  const store = await deps.store();
  const { workspaceId, channelId, threadTs, userId: memberId } = message;
  const owner: DraftOwner = { workspaceId, orgId: deps.orgId, channelId, threadTs, memberId };
  const target = await store.scheduleForEdit(owner, id);
  if (target === "forbidden" && (await readProfile(deps, message)).isAdmin)
    return `${creatorOnly} Hand it over first with \`schedule ${id} handover @member\`.`;
  if (typeof target === "string") return scheduleEditConflict(id, target);
  const value = text?.trim();
  if (!value) return "Give the new task, time, or model.";
  const { schedule, revision } = target;
  const preview = await previewEdit(schedule, action, value, deps);
  if ("error" in preview) return preview.error;
  const { edit, lines } = preview;
  const rule = edit.kind === "time" ? edit.rule : schedule.rule;
  const quote = scheduleQuote(
    deps,
    edit.kind === "task" ? edit.prompt : schedule.prompt,
    rule,
    schedule.webhook || rule.kind === "webhook" || isEvent(rule),
    edit.kind === "model" ? edit.model : schedule.model,
  );
  if ("error" in quote) return quote.error;
  const refusal = await store.saveScheduleEditDraft(owner, { scheduleId: id, revision, edit });
  if (typeof refusal === "string") return scheduleEditConflict(id, refusal);
  if (refusal) return refusal.error;
  const frequency = rule.kind === "interval" ? frequencyLines(rule, quote.daily) : [];
  return [...lines, quote.line, ...frequency, confirmSchedulePrompt].join("\n");
}
