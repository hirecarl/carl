import { D1LedgerRepository } from "@carl/billing";
import { memberId, microUsd, orgId, taskId, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import type { D1SlackInstallations } from "@carl/slack";
import { seedActivePlan, signSlackRequest, slackMention } from "@carl/testing";
import { getAgentByName } from "agents";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import worker from "../../src/index.js";
import { messageJob } from "../../src/job.js";
import type { MessageJob, queueJob } from "../../src/job.js";
import { WorkspaceLedger } from "../../src/workspace-ledger.js";

export const creator = memberId.parse("U_CREATOR");
export const admin = memberId.parse("U_ADMIN");
export const channel = "C_SCHEDULE";
export const parent = "1700000000.000001";
let eventNumber = 0;

export function queueStub() {
  const send = vi.fn<Queue["send"]>().mockResolvedValue({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  });
  return { send, sendBatch: vi.fn<Queue["sendBatch"]>() };
}

export async function createScheduleFixture(
  name: string,
  installations: D1SlackInstallations | undefined,
  funded = true,
) {
  const team = workspaceId.parse(`T_schedule_${name}`);
  const org = env.DB ? orgId.parse(`schedule-${name}`) : undefined;
  if (env.DB && org) {
    if (!installations) throw new Error("Hosted tests need Slack installations");
    await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0)").bind(org).run();
    await seedActivePlan(env.DB, org);
    await installations.link(
      {
        teamId: team,
        orgId: org,
        botUserId: memberId.parse("U_CARL"),
        botToken: "xoxb-fixture-schedules",
        installerUserId: creator,
      },
      0,
    );
    if (funded) {
      await new D1LedgerRepository(env.DB).append(org, {
        kind: "topup",
        amount: microUsd(100_000),
        idempotencyKey: `topup-${name}`,
        createdAt: 0,
      });
    }
  }

  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const queue = queueStub();
  await runInDurableObject(workspace, (agent) => {
    Object.defineProperty(agent, "env", { value: { ...env, CARL_JOBS: queue } });
  });
  if (!env.DB && !funded) {
    const hold = await workspace.reserve({
      workspaceId: team,
      memberId: creator,
      taskId: taskId.parse("fixture-member-spend"),
      kind: "model",
      maxCost: microUsd(100_000),
    });
    if (hold.kind !== "reserved") throw new Error("Could not seed member spend");
    await workspace.settle(hold.reservation.id, microUsd(100_000));
  }
  const scope = { workspaceId: team, orgId: org };

  return {
    team,
    org,
    workspace,
    queue,
    activity: () => workspace.dashboardActivity({ ...scope, memberId: creator }),
    list: () =>
      workspace.listWorkspaceSchedules({
        ...scope,
        channelId: channel,
        memberId: admin,
        isAdmin: true,
      }),
    ledger: () =>
      env.DB && org
        ? new D1LedgerRepository(env.DB).entries(org, {})
        : runInDurableObject(workspace, (agent) =>
            new WorkspaceLedger(team, agent.sql.bind(agent)).entries(team, {}),
          ),
  };
}

export type Fixture = Awaited<ReturnType<typeof createScheduleFixture>>;

export function readTimer(f: Fixture, id: string) {
  return runInDurableObject(f.workspace, (agent) => agent.getScheduleById(id));
}

export async function deliver(
  body: ReturnType<typeof queueJob.parse> | Omit<MessageJob, "kind">,
  id: string,
  attempts = 1,
) {
  const batch = createMessageBatch("carl-jobs", [{ id, timestamp: Date.now(), body, attempts }]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  return getQueueResult(batch, context);
}

interface SlackPost {
  text: string;
  user?: string;
  thread?: string;
  dm?: boolean;
  mention?: boolean;
  ts?: string;
  legacy?: boolean;
}

export async function slackIngress(payload: object, learning?: boolean) {
  const body = JSON.stringify(payload);
  const headers = await signSlackRequest(
    body,
    env.SLACK_SIGNING_SECRET,
    Math.floor(Date.now() / 1000),
  );
  const queue = queueStub();
  const response = await worker.fetch(
    new Request("https://carl.example.test/slack/events", { method: "POST", headers, body }),
    {
      ...env,
      CARL_JOBS: queue,
      ...(learning !== undefined && { CARL_CHANNEL_LEARNING: learning }),
    },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  return queue.send.mock.calls[0]?.[0];
}

export async function post(team: WorkspaceId, options: SlackPost) {
  const { text, user = creator, thread, dm, mention = !dm, ts, legacy } = options;
  const eventId = `Ev_schedule_${String(++eventNumber)}`;
  const job = messageJob.parse(
    await slackIngress({
      ...slackMention,
      team_id: team,
      event_id: eventId,
      event: {
        type: mention ? "app_mention" : "message",
        user,
        channel: dm ? "D_SCHEDULE" : channel,
        ts: ts ?? `1700000000.${String(eventNumber + 100).padStart(6, "0")}`,
        ...(thread && { thread_ts: thread }),
        text: mention ? `<@U_CARL> ${text}` : text,
      },
    }),
  );
  const { eventId: jobId, message, retryNum } = job;
  expect(
    (await deliver(legacy ? { eventId: jobId, message, retryNum } : job, eventId)).explicitAcks,
  ).toEqual([eventId]);
}

export function storedRows(f: Fixture, sql: string, ...bindings: (string | number)[]) {
  return runInDurableObject(f.workspace, (_agent, state) =>
    state.storage.sql.exec<Record<string, string | number | null>>(sql, ...bindings).toArray(),
  );
}
