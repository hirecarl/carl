import { expect, it, vi } from "vitest";
import { createLogger, memberId, taskId, workspaceId } from "../index.js";
import { skillToolsEstimate, taskSkills } from "./skill-tools.js";
import type { SkillSource } from "../skills/skill-source.js";
import type { TaskInput } from "./task.js";

const member = memberId.parse("U_MEMBER");
const summary = (name: string) => ({ name, description: `About ${name}` });

function setup(prompt: string, channelId = "C1", resume?: TaskInput["resume"]) {
  const skills = {
    list: vi.fn<SkillSource["list"]>().mockResolvedValue({
      workspace: [summary("weekly-report"), summary("triage")],
      personal: [summary("my-notes"), summary("triage")],
    }),
    load: vi
      .fn<SkillSource["load"]>()
      .mockImplementation(({ scope, name, file }) =>
        Promise.resolve({ text: `${scope} ${name} ${file ?? "text"}`, files: ["a.md"] }),
      ),
  };
  const log = vi.fn();
  const task = {
    id: taskId.parse("t"),
    ref: { workspaceId: workspaceId.parse("T1"), channelId, threadTs: "1.1" },
    memberId: member,
    prompt,
    ...(resume && { resume }),
  };
  return { skills, log, run: () => taskSkills(task, { skills, logger: createLogger(log) }) };
}

async function use(
  { tools }: Awaited<ReturnType<typeof taskSkills>>,
  input: { name: string; file?: string },
) {
  const execute = tools.use_skill?.execute;
  if (!execute) throw new Error("Expected use_skill");
  return execute(input, { toolCallId: "t", messages: [], context: {} });
}

it("gives the model names and short descriptions, and a skill's text only when it asks", async () => {
  const { skills, run } = setup("Hello", "D1");
  const result = await run();
  expect(result.instructions).toContain("- weekly-report: About weekly-report\n- triage:");
  expect(result.instructions).not.toContain("my-notes");
  expect(JSON.stringify(result.messages)).toContain("- my-notes: About my-notes");
  expect(skills.load).not.toHaveBeenCalled();
  const text = await use(result, { name: "weekly-report" });
  expect(text).toContain("workspace weekly-report text");
  expect(text).toContain("a.md");
  expect(await use(result, { name: "weekly-report", file: "a.md" })).toContain(
    "workspace weekly-report a.md",
  );
  expect(skills.load).toHaveBeenLastCalledWith({
    member,
    scope: "workspace",
    name: "weekly-report",
    file: "a.md",
  });
});

it("prefers the member's own skill in their DM", async () => {
  const { run } = setup("Triage this", "D1");
  expect(await use(await run(), { name: "triage" })).toContain("personal triage text");
});

it("offers a personal skill in a channel only when the request names it", async () => {
  const silent = setup("Summarize the thread");
  const result = await silent.run();
  expect(result.messages).toEqual([]);
  expect(result.personal).toEqual([]);
  expect(await use(result, { name: "my-notes" })).toContain("no skill or file by that name");
  expect(silent.skills.load).not.toHaveBeenCalled();
  expect(await use(result, { name: "triage" })).toContain("workspace triage text");

  const named = await setup("Use my notes for this").run();
  expect(named.personal).toEqual(["my-notes"]);
  expect(await use(named, { name: "my-notes" })).toContain("personal my-notes text");
});

it("loads the skill of `skill run` before the first model step", async () => {
  const { messages } = await setup("skill run weekly-report for sales").run();
  expect(messages).toEqual([
    {
      role: "user",
      content: expect.stringMatching(
        /^Run this skill for my request\.[\s\S]*workspace weekly-report text/,
      ) as string,
    },
  ]);
});

it("tells the model when the skill of `skill run` can't be loaded", async () => {
  const missing = await setup("skill run nothing-here").run();
  expect(missing.messages[0]?.content).toContain("couldn't be loaded");
  const failing = setup("skill run weekly-report");
  failing.skills.load.mockRejectedValue(new Error("down"));
  expect((await failing.run()).messages[0]?.content).toContain("couldn't be loaded");
});

it("keeps a resumed task's personal skills and adds no messages again", async () => {
  const state = {
    kind: "chat" as const,
    messages: [],
    toolCallId: "t",
    stepsUsed: 1,
    calls: 0,
    readUntrusted: false,
    personalSkills: ["my-notes"],
  };
  const result = await setup("", "C1", { state, result: "ok" }).run();
  expect(result.messages).toEqual([]);
  expect(await use(result, { name: "my-notes" })).toContain("personal my-notes text");
});

it("continues without skills when they can't be listed, and logs no text", async () => {
  const { skills, log, run } = setup("my-notes please");
  skills.list.mockRejectedValue(new Error("secret text"));
  const result = await run();
  expect(result.messages).toEqual([]);
  expect(result.tools).toHaveProperty("use_skill");
  expect(JSON.stringify(log.mock.calls)).toContain("skills.list.failed");
  expect(JSON.stringify(log.mock.calls)).not.toContain("secret text");
});

it("keeps the tool definition small and the same for every task", () => {
  expect(new TextEncoder().encode(skillToolsEstimate).byteLength).toBeLessThan(450);
});
