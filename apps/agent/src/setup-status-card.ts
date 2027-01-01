import { html } from "hono/html";
import type { SetupStatus } from "./wiring/setup-status.js";

const slack = { ok: "Works", rejected: "Rejected by Slack", unchecked: "Could not check" };
const model = {
  ok: "Works",
  rejected: "Rejected",
  missing: "Not set",
  unchecked: "Could not check",
  skipped: "Not checked",
};
const events = {
  received: "Received",
  "last-day": "Received in the last day",
  "last-week": "Received in the last week",
  stale: "Last received over a week ago",
  none: "None yet",
  unchecked: "Could not check",
};

export function statusCard(status: SetupStatus) {
  return html`<section class="card">
    <h2>Status</h2>
    <p class="status">
      <span>Slack token: <strong>${slack[status.slack]}</strong></span>
      <span>Model key: <strong>${model[status.model]}</strong></span>
      <span>Slack events: <strong>${events[status.events]}</strong></span>
    </p>
    ${
      status.events === "none" || status.events === "stale"
        ? html`<p>
            ${
              status.events === "stale"
                ? "This is normal if nobody has written to Carl. Otherwise, check"
                : "Check"
            }
            the Request URL in Slack's Event Subscriptions and the signing secret in your Worker
            settings.${status.events === "none" ? " Invite Carl to a channel or send Carl a DM." : ""}
          </p>`
        : ""
    }
  </section>`;
}

export function configStatusCard(keys: readonly string[]) {
  return html`<section class="card">
    <h2>Status</h2>
    <p>Missing or invalid settings</p>
    <ul>
      ${keys.map((key) => html`<li><code>${key}</code></li>`)}
    </ul>
    <p>Set these in your Worker's <strong>Settings → Variables and Secrets</strong>.</p>
  </section>`;
}
