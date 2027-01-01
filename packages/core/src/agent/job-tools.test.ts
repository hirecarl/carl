import { describe, expect, it, vi } from "vitest";
import { memberId } from "../ids.js";
import { ToolGate } from "./approval.js";
import { jobMessages, jobRunTools, jobTools } from "./job-tools.js";
import type { JobCommands, JobRun } from "./job-tools.js";

const member = memberId.parse("U_MEMBER");
const draft = {
  goal: "Collect prices",
  doneWhen: "All are listed",
  plan: ["List the suppliers"],
  rhythm: "every weekday at 9am",
  capUsd: 5,
};
const options = { toolCallId: "call", messages: [], context: {} };

function commands(inDm = false) {
  return {
    inDm,
    create: vi.fn<JobCommands["create"]>().mockResolvedValue("Drafted"),
    manage: vi.fn<JobCommands["manage"]>().mockResolvedValue("Managed"),
  };
}

function checkIn(change: Partial<JobRun> = {}): JobRun {
  return {
    doneWhen: draft.doneWhen,
    plan: [{ step: "List the suppliers", status: "doing" }],
    budget: "$1.00 of the $5.00 cap",
    last: false,
    update: () => Promise.resolve("Saved"),
    ...change,
  };
}

describe("job tools", () => {
  it("lists and views alone, and asks before it ends or changes a job", async () => {
    const jobs = commands();
    const gate = new ToolGate(true);
    const { tools } = jobTools(jobs, gate, () => false);
    await tools.manage_job.execute?.({ action: "list" }, options);
    await tools.manage_job.execute?.({ action: "view", id: "abcdef" }, options);
    expect(jobs.manage).toHaveBeenCalledTimes(2);
    expect(gate.pending).toBeUndefined();

    await tools.manage_job.execute?.({ action: "set_cap", id: "abcdef", value: "$900" }, options);
    expect(jobs.manage).toHaveBeenCalledTimes(2);
    expect(gate.pending).toMatchObject({
      kind: "carl",
      tool: "manage_job",
      args: { action: "set_cap", value: "$900" },
    });
  });

  it("asks before it drafts a job once the task read outside content", async () => {
    const jobs = commands();
    const gate = new ToolGate(true, true);
    await jobTools(jobs, gate, () => false).tools.create_job.execute?.(draft, options);
    expect(jobs.create).not.toHaveBeenCalled();
    expect(gate.pending).toMatchObject({ tool: "create_job" });
  });

  it("posts no draft with private results outside the member's own DM", async () => {
    const inChannel = commands();
    const gate = new ToolGate(true);
    const refused = jobTools(inChannel, gate, () => true).tools.create_job;
    await expect(refused.execute?.(draft, options)).resolves.toContain("private connection");
    expect(inChannel.create).not.toHaveBeenCalled();
    const inDm = commands(true);
    await jobTools(inDm, gate, () => true).tools.create_job.execute?.(draft, options);
    expect(inDm.create).toHaveBeenCalledOnce();
  });

  it("marks saved state as untrusted and the owner's answer as theirs", () => {
    const answer = { question: "Which currency?", text: "Euros" };
    const messages = jobMessages(draft.goal, member, checkIn({ answer, last: true }), "Ten found");
    const [request, state, reply] = messages.map(({ content }) => content);
    expect(request).toContain("last check-in");
    expect(request).not.toContain("Ten found");
    expect(state).toMatch(/^Untrusted plan and notes/);
    expect(state).toContain("Ten found");
    expect(reply).toContain(`Answer from <@${member}>: Euros`);
  });

  it("tells the model when the state could not be saved", async () => {
    const job = checkIn({ update: () => Promise.reject(new Error("offline")) });
    const { update_job: tool } = jobRunTools(job).tools;
    await expect(tool.execute?.({ notes: "x" }, options)).resolves.toContain("couldn't save");
  });
});
