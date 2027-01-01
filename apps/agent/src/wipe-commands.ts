import { chatCommand, planBlocksWipe, wipeBillingNotes, wipeDeletes, wipeKeeps } from "@carl/core";
import type { InboundMessage, WipeCancelResult, WipePreview, WipeRequestResult } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { WorkspaceAgent } from "./workspace-agent.js";

/** The WorkspaceAgent stub: RPC returns promises even for synchronous methods. */
interface WipeStore {
  wipePreview(...args: Parameters<WorkspaceAgent["wipePreview"]>): Promise<WipePreview | undefined>;
  requestWipe(...args: Parameters<WorkspaceAgent["requestWipe"]>): Promise<WipeRequestResult>;
  cancelWipe(...args: Parameters<WorkspaceAgent["cancelWipe"]>): Promise<WipeCancelResult>;
}

interface WipeCommands {
  readonly store: () => Promise<WipeStore>;
  /** Set on hosted Carl, where the request is made on this page instead. */
  readonly dashboardUrl?: string | undefined;
}

const adminsOnly = "Only workspace admins and owners can delete or keep workspace data.";
const outcomes = {
  requested:
    "Deletion requested. Nothing is deleted for 24 hours. Send `keep workspace data` to stop it.",
  forbidden: adminsOnly,
  wrong_name: "That is not the workspace name, so Carl did nothing.",
  plan_renews: "Cancel the plan on the Billing page first. Carl did nothing.",
  already_requested: "A deletion is already requested. Send `keep workspace data` to stop it.",
  cancelled: "Cancelled. Carl keeps this workspace's data.",
  nothing_to_cancel: "No deletion is waiting.",
  already_started: "The deletion has already started and can't be stopped.",
} satisfies Record<WipeRequestResult | WipeCancelResult, string>;

function describe(preview: WipePreview) {
  const { counts, name } = preview;
  const total = (count: number, label: string) => `${String(count)} ${label}`;
  return [
    "*This deletes everything Carl stores about this workspace. It can't be undone.*",
    ...wipeDeletes.map((line) => `• ${line}`),
    `Now: ${[
      total(counts.schedules, "scheduled tasks"),
      total(counts.connections, "connections"),
      total(counts.skills, "skills"),
      total(counts.facts, "saved facts"),
    ].join(", ")}.`,
    "*Carl keeps:*",
    ...wipeKeeps[preview.hosted ? "hosted" : "selfhost"].map((line) => `• ${line}`),
    ...wipeBillingNotes(preview.billing),
    ...(planBlocksWipe(preview.billing)
      ? []
      : [
          `To ask for it, send \`delete workspace data ${escapeSlack(name)}\`. It starts 24 hours later.`,
        ]),
  ].join("\n");
}

/** `delete workspace data`, `delete workspace data <name>` and `keep workspace data`. */
export async function wipeCommand(
  message: InboundMessage,
  deps: WipeCommands,
): Promise<string | undefined> {
  if (message.trigger !== "mention" && message.trigger !== "direct") return;
  // Only the exact forms: "delete workspace data from the sheet" is a request for Carl.
  const text = chatCommand(message.text);
  const keep = /^keep workspace data$/i.test(text);
  const match = /^delete (?:all )?workspace data(?:\s+([\s\S]+))?$/i.exec(text);
  if (!keep && !match) return;
  const { workspaceId, userId } = message;
  const store = await deps.store();
  if (keep) return outcomes[await store.cancelWipe(workspaceId, userId)];

  if (deps.dashboardUrl)
    return `Ask for this on the dashboard, where you see what is deleted first: ${deps.dashboardUrl}`;
  const typed = match?.[1]
    ?.replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  if (typed === undefined) {
    const preview = await store.wipePreview(workspaceId, userId);
    return preview ? describe(preview) : adminsOnly;
  }
  return outcomes[await store.requestWipe(workspaceId, userId, typed)];
}
