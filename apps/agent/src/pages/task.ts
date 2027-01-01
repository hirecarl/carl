import { pageChange } from "@carl/core";
import type { OrgId, PageStore, PendingCall, TaskInput } from "@carl/core";
import type { WorkspaceAgent } from "../workspace-agent.js";

type Workspace = () => Promise<
  Pick<DurableObjectStub<WorkspaceAgent>, "publishPage" | "readPage" | "changePage">
>;

interface PageWiring {
  readonly orgId: OrgId | undefined;
  readonly workspace: Workspace;
}

/** Who a task acts for, and the conversation it runs in. */
const actorOf = (
  { ref, memberId }: Pick<TaskInput, "ref" | "memberId">,
  { orgId }: PageWiring,
) => ({
  workspaceId: ref.workspaceId,
  channelId: ref.channelId,
  memberId,
  orgId,
});

/** The workspace's pages for one task's member. */
export function taskPageStore(
  task: Pick<TaskInput, "ref" | "memberId">,
  wiring: PageWiring,
): PageStore {
  const actor = actorOf(task, wiring);
  const { workspace } = wiring;
  return {
    publish: async (draft) => (await workspace()).publishPage(actor, draft),
    read: async (id, offset) => (await workspace()).readPage(actor, id, offset),
    change: async (change) => (await workspace()).changePage(actor, change, false),
  };
}

/** Runs the change a member approved, for exactly the version the request named. */
export async function runApprovedPageCall(
  call: Extract<PendingCall, { kind: "page" }>,
  task: Pick<TaskInput, "ref" | "memberId">,
  wiring: PageWiring,
) {
  const change = pageChange.safeParse(call.args);
  if (!change.success) return "Carl didn't run it: the request isn't valid.";
  const result = await (
    await wiring.workspace()
  ).changePage(actorOf(task, wiring), change.data, true);
  return result.kind === "ask" ? "Carl didn't run it." : result.text;
}
