import { memberId } from "@carl/core";
import type { MemberId, WorkspaceId } from "@carl/core";
import type { SlackAPIClient } from "slack-web-api-client";
import { z } from "zod";
import { slackCall } from "./client.js";

const pageSize = 200;
const maxPages = 5;
const maxAdmins = 20;

const adminFields = z.object({
  id: z.string().min(1),
  team_id: z.string().optional(),
  deleted: z.boolean().optional(),
  is_bot: z.boolean().optional(),
  is_stranger: z.boolean().optional(),
  is_admin: z.boolean().optional(),
  is_owner: z.boolean().optional(),
  is_primary_owner: z.boolean().optional(),
});
type AdminFields = z.infer<typeof adminFields>;

const userInfo = z.object({ user: adminFields });
const userPage = z.object({
  members: z.array(adminFields),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

function isAdmin(user: AdminFields, workspace: WorkspaceId): boolean {
  if (user.deleted || user.is_bot || user.is_stranger) return false;
  if (user.team_id !== undefined && user.team_id !== workspace) return false;
  return user.is_admin === true || user.is_owner === true || user.is_primary_owner === true;
}

/** Slack workspace admins and owners. Deleted users and bots never count. */
export async function isSlackAdmin(
  client: SlackAPIClient,
  workspace: WorkspaceId,
  member: MemberId,
): Promise<boolean> {
  const { user } = await slackCall(
    "users.info",
    () => client.users.info({ user: member }),
    userInfo,
  );
  return user.id === member && isAdmin(user, workspace);
}

/** At most 20 admins from the first 1,000 members, enough to reach someone who can act. */
export async function listSlackAdmins(
  client: SlackAPIClient,
  workspace: WorkspaceId,
): Promise<MemberId[]> {
  const admins: MemberId[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await slackCall(
      "users.list",
      () => client.users.list({ limit: pageSize, ...(cursor ? { cursor } : {}) }),
      userPage,
    );
    for (const user of result.members) {
      if (isAdmin(user, workspace)) admins.push(memberId.parse(user.id));
      if (admins.length >= maxAdmins) return admins;
    }
    cursor = result.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  return admins;
}
