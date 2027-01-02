/** What "delete workspace data" says in Slack and on the dashboard (ADR 0060). */

/** How long a request waits before anything is deleted, so any admin can cancel it. */
export const wipeWaitMs = 24 * 60 * 60 * 1_000;

/** The same after an uninstall, which must be done within 24 hours. Reinstalling keeps the data. */
export const uninstallWaitMs = 12 * 60 * 60 * 1_000;

export const wipeDeletes = [
  "Settings, workspace instructions, spend limits and saved model keys",
  "Connections, with their sign-ins and API keys",
  "Scheduled tasks, their webhooks, run history and pending approvals",
  "Skills, saved facts, facts learned from channels and the activity log",
  "Published pages, with every version. Their links stop working",
  "Carl's working memory and generated images in every thread",
];

export const wipeKeeps = {
  hosted: [
    "Billing records (charges, top-ups, invoices and checkout attempts), for accounting",
    "Your organization, its remaining credits and saved card, and your sign-in accounts",
    "Messages and files already posted in Slack",
    "Cloudflare's database backups, which expire within 30 days",
  ],
  selfhost: [
    "The Slack app and the keys set on your Cloudflare Worker",
    "Messages and files already posted in Slack",
    "Cloudflare's database backups, which expire within 30 days",
  ],
};

export interface WipeBilling {
  /** No other Slack workspace uses the organization's plan and credits. */
  readonly lastWorkspace: boolean;
  /** The plan will charge again unless it is cancelled. */
  readonly planRenews: boolean;
  /** When a cancelled plan ends, in epoch milliseconds. */
  readonly planEndsAt?: number | undefined;
  readonly creditsMicroUsd: number;
}

export interface WipePreview {
  /** The name an admin types to confirm. */
  readonly name: string;
  readonly hosted: boolean;
  readonly counts: {
    readonly connections: number;
    readonly schedules: number;
    readonly skills: number;
    readonly facts: number;
    readonly events: number;
    readonly threads: number;
  };
  readonly billing?: WipeBilling | undefined;
  readonly pending?:
    { readonly requestedBy: string; readonly dueAt: number; readonly started: boolean } | undefined;
}

export type WipeRequestResult =
  "requested" | "forbidden" | "wrong_name" | "plan_renews" | "already_requested";
export type WipeCancelResult = "cancelled" | "forbidden" | "nothing_to_cancel" | "already_started";

/** Whether the plan would keep charging for a workspace with no data left. */
export function planBlocksWipe(billing: WipeBilling | undefined) {
  return Boolean(billing?.lastWorkspace && billing.planRenews);
}

/** What happens to money, said before the admin confirms. */
export function wipeBillingNotes(billing: WipeBilling | undefined): string[] {
  if (!billing) return [];
  const { lastWorkspace, planRenews, planEndsAt, creditsMicroUsd } = billing;
  const notes: string[] = [];
  if (!lastWorkspace)
    notes.push(
      "Your plan and credits stay, because another workspace of your organization uses them.",
    );
  else if (planRenews)
    notes.push(
      "Your plan still renews. Cancel it on the Billing page first. Carl never cancels or refunds it for you.",
    );
  else if (planEndsAt !== undefined)
    notes.push(
      `Your cancelled plan runs until ${new Date(planEndsAt).toISOString().slice(0, 10)}. Deleting does not refund the days left.`,
    );
  if (lastWorkspace && creditsMicroUsd > 0)
    notes.push(
      `Your $${(creditsMicroUsd / 1_000_000).toFixed(2)} of credits stays with your organization and is not refunded.`,
    );
  if (lastWorkspace) notes.push("Auto top-up is turned off.");
  return notes;
}
