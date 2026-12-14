import { AutoTopUpCharger, D1LedgerRepository, HostedBillingGate, dollars } from "@carl/billing";
import type { AutoTopUpNotice, AutoTopUpStopReason } from "@carl/billing";
import { parseWebEnv } from "@carl/config";
import type { OrgId } from "@carl/core";
import {
  D1SlackInstallations,
  importTokenKey,
  sendDirectMessage,
  slackErrorCode,
} from "@carl/slack";
import type Stripe from "stripe";
import { billingLogger } from "./log.js";

interface Bindings {
  readonly DB: D1Database;
}

const stopped: Record<AutoTopUpStopReason, string> = {
  declined: "your saved card was declined",
  needs_authentication:
    "your bank asked to confirm the payment, which it cannot do while you are away",
  card_unavailable: "your saved card can no longer be charged",
  blocked_region: "Carl credits are not available in your billing region",
  unconfirmed: "Stripe never confirmed the last charge",
  payment_reversed: "a payment was refunded or disputed",
};

/** The Slack DM admins get. Every notice links to the dashboard. */
function autoTopUpNoticeText(notice: AutoTopUpNotice, dashboardUrl: string): string {
  if (notice.kind === "credited") {
    return `Carl added ${dollars(notice.amount)} to your credits. <${dashboardUrl}|See auto top-up>.`;
  }
  if (notice.kind === "cap_reached") {
    return [
      `Carl's auto top-up reached this month's ${dollars(notice.monthlyCap)} limit, so it did not add more credits.`,
      `<${dashboardUrl}|Add credits or raise the limit> to keep Carl working.`,
    ].join(" ");
  }
  return [
    `Carl could not add credits automatically: ${stopped[notice.reason]}.`,
    "Auto top-up is now off, and Carl stops when the balance runs out.",
    `<${dashboardUrl}|Add credits and turn auto top-up back on>.`,
  ].join(" ");
}

/** DMs the member who installed Carl in each workspace of the organization. Never throws. */
async function notifyAdmins(env: Bindings, orgId: OrgId, notice: AutoTopUpNotice) {
  try {
    const config = parseWebEnv(env);
    const store = new D1SlackInstallations(
      env.DB,
      await importTokenKey(config.SLACK_TOKEN_ENCRYPTION_KEY),
    );
    const text = autoTopUpNoticeText(notice, `${config.BETTER_AUTH_URL}/app/billing#auto-top-up`);
    for (const { teamId } of await store.listForOrg(orgId)) {
      try {
        const installer = await store.installer(teamId);
        if (installer) await sendDirectMessage(await store.botToken(teamId), installer, text);
      } catch (error) {
        billingLogger.error("auto_top_up_notice_failed", { orgId, code: slackErrorCode(error) });
      }
    }
  } catch (error) {
    billingLogger.error("auto_top_up_notice_failed", { orgId, code: slackErrorCode(error) });
  }
}

/** Credits a verified payment to the organization's ledger, once per payment. */
export function creditPayment(env: Bindings, feeBps: number) {
  const ledger = new D1LedgerRepository(env.DB);
  return (orgId: OrgId, payment: Parameters<HostedBillingGate["credit"]>[0]) =>
    new HostedBillingGate({ orgId, ledger, feeBps, logger: billingLogger }).credit(payment);
}

export function autoTopUpCharger(
  env: Bindings,
  stripe: Stripe,
  feeBps: number,
  now: () => number = Date.now,
) {
  return new AutoTopUpCharger({
    stripe,
    d1: env.DB,
    credit: creditPayment(env, feeBps),
    notify: (orgId, notice) => notifyAdmins(env, orgId, notice),
    logger: billingLogger,
    now,
  });
}
