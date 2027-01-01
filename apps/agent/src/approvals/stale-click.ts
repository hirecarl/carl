import { approvalWait, describePendingCall } from "@carl/core";
import type { MemberId } from "@carl/core";
import { slackToolName } from "../mcp/commands.js";
import type { ApprovalRow } from "./store.js";

/**
 * What to tell a member who pressed a button on a request that is no longer pending. Undefined for
 * the deciding member's own click arriving again: a double click or a queue redelivery.
 */
export function staleClickText(
  row: ApprovalRow,
  click: { readonly memberId: MemberId; readonly decision: "approve" | "reject" | "always" },
) {
  const { tool } = describePendingCall(row.call);
  const request = `the request to run ${slackToolName(tool)}`;
  if (row.status === "expired" || row.decided_by === null) {
    return `Your click changed nothing: ${request} expired after ${approvalWait(row.call).text}, so Carl didn't run it.`;
  }
  const rejected = row.status === "rejected";
  if (row.decided_by === click.memberId && rejected === (click.decision === "reject")) return;
  const verb = rejected ? "rejected" : "approved";
  return `Your click changed nothing: <@${row.decided_by}> already ${verb} ${request}.`;
}
