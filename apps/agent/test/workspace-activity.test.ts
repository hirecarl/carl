import { memberId, orgId, taskId, workspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { WorkspaceActivity } from "../src/workspace-activity.js";
import type { ActivityChange } from "../src/workspace-activity.js";

const workspace = workspaceId.parse("T_ACTIVITY_STORE");
const member = memberId.parse("U_ACTIVITY");
const org = orgId.parse("org-activity");
const scope = { workspaceId: workspace, memberId: member, orgId: org };
const day = 86_400_000;
const link = "https://slack.example.test/card";

function start(id: string, at: number): Extract<ActivityChange, { event: "start" }> {
  return {
    ...scope,
    taskId: taskId.parse(id),
    at,
    event: "start",
    kind: "message",
    scheduleId: null,
    channelId: "C_TEST",
  };
}

it("prunes at 30 days and reports stale running as failed without changing the row", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  await runInDurableObject(stub, (agent, { storage }) => {
    let now = 31 * day;
    const store = new WorkspaceActivity(agent.sql.bind(agent), storage, () => now);
    store.record(start("old", now - 30 * day + 1));
    store.record(start("stale", now - 31 * 60_000));
    store.record(start("running", now - 29 * 60_000));
    now += 1;
    expect(store.list(member, org).map(({ taskId, status }) => [taskId, status])).toEqual([
      ["running", "running"],
      ["stale", "failed"],
    ]);
    store.cleanup();
    expect(
      storage.sql.exec("SELECT task_id, status FROM activity ORDER BY task_id").toArray(),
    ).toEqual([
      { task_id: "running", status: "running" },
      { task_id: "stale", status: "running" },
    ]);
  });
});

it("caps each member per organization and includes older approvals within the latest 50", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_ACTIVITY_CAP");
  await runInDurableObject(stub, (agent, { storage }) => {
    const now = 31 * day;
    const store = new WorkspaceActivity(agent.sql.bind(agent), storage, () => now);
    const waiting = start("approval", now - 300);
    store.record(waiting);
    store.record({
      ...waiting,
      event: "waiting",
      tool: "create_issue",
      connection: "Linear",
      link,
    });
    const oldOrg = orgId.parse("previous-install");
    store.record({ ...start("previous-org-task", now - 310), orgId: oldOrg });
    for (let i = 0; i < 210; i++) store.record(start(`message-${String(i)}`, now - 210 + i));
    const other = memberId.parse("U_OTHER");
    store.record({ ...start("other", now), memberId: other });
    const page = store.list(member, org);
    expect(page).toHaveLength(50);
    expect(page[0]?.taskId).toBe("message-209");
    expect(page.at(-1)).toMatchObject({ taskId: "approval", status: "waiting" });
    expect(store.list(other, org).map(({ taskId }) => taskId)).toEqual(["other"]);
    expect(store.list(member, oldOrg).map(({ taskId }) => taskId)).toEqual(["previous-org-task"]);
    expect(
      storage.sql
        .exec("SELECT task_id FROM activity WHERE member_id = ? AND org_id = ?", member, org)
        .toArray(),
    ).toHaveLength(200);
  });
});

it("scopes reads and writes and prevents late changes from reopening a terminal row", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_ACTIVITY_TRANSITIONS");
  await runInDurableObject(stub, (agent, { storage }) => {
    const now = 31 * day;
    const store = new WorkspaceActivity(agent.sql.bind(agent), storage, () => now);
    const requested = start("task", now - 5);
    const wait = {
      ...scope,
      taskId: requested.taskId,
      event: "waiting",
      at: now - 4,
      tool: "create_issue",
      connection: "Linear",
      link,
    } as const;
    const done = {
      ...scope,
      taskId: requested.taskId,
      event: "finish",
      status: "done",
      link: null,
      at: now - 3,
    } as const;
    const foreign = orgId.parse("other-org");
    store.record(requested);
    store.record(wait);
    store.record(done);
    store.record({ ...done, orgId: foreign, event: "resume" });
    expect(store.list(member, org)[0]).toMatchObject({ status: "waiting", link });
    expect(store.list(member, foreign)).toEqual([]);
    expect(store.list(memberId.parse("U_OTHER"), org)).toEqual([]);
    store.record({ ...done, event: "resume" });
    store.record({ ...wait, at: now - 2 });
    store.record(done);
    expect(store.list(member, org)[0]?.status).toBe("waiting");
    store.record({ ...done, event: "resume", at: now - 1 });
    store.record({ ...done, at: now });
    store.record({ ...requested, at: now + 1 });
    store.record({ ...wait, at: now + 2 });
    store.record({ ...done, event: "resume", at: now + 3 });
    expect(store.list(member, org)[0]).toMatchObject({ status: "done", link: null });
    store.clear(org);
    store.record(requested);
    expect(store.list(member, org)).toEqual([]);
  });
});

it("clears only the removed install's tasks when the wipe runs after a reinstall", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_ACTIVITY_REINSTALL");
  await runInDurableObject(stub, (agent, { storage }) => {
    const now = 31 * day;
    const store = new WorkspaceActivity(agent.sql.bind(agent), storage, () => now);
    const other = orgId.parse("other-org");
    const reinstalledAt = now - 50;
    store.record(start("before", reinstalledAt - 1));
    store.record(start("after", reinstalledAt));
    store.record({ ...start("elsewhere", now - 100), orgId: other });
    store.clear(org, reinstalledAt);
    store.record(start("late", reinstalledAt - 1));
    store.record(start("next", now));
    expect(store.list(member, org).map(({ taskId }) => taskId)).toEqual(["next", "after"]);
    expect(store.list(member, other).map(({ taskId }) => taskId)).toEqual(["elsewhere"]);
  });
});
