import type { WorkspaceId } from "@carl/core";
import { z } from "zod";

export const slackUser = z.object({
  id: z.string().optional(),
  deleted: z.boolean().optional(),
  is_bot: z.boolean().optional(),
  is_primary_owner: z.boolean().optional(),
  is_admin: z.boolean().optional(),
  is_owner: z.boolean().optional(),
  is_stranger: z.boolean().optional(),
  is_restricted: z.boolean().optional(),
  is_ultra_restricted: z.boolean().optional(),
  team_id: z.string().optional(),
});

/** A guest, or someone from another company. */
export function outsider(user: z.infer<typeof slackUser>, workspace: WorkspaceId) {
  const foreign = user.team_id !== undefined && user.team_id !== workspace;
  return [user.is_stranger, user.is_restricted, user.is_ultra_restricted, foreign].includes(true);
}
