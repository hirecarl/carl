import type { FlexibleSchema, ToolExecuteFunction } from "ai";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolGate } from "./approval.js";
import { carlTools, carlToolsEstimate, runApprovedCarlCall } from "./carl-tools.js";
import type { CarlCommands } from "./carl-tools.js";

function setup(untrusted = false) {
  const commands = {
    connect: vi.fn<CarlCommands["connect"]>().mockResolvedValue("setup link sent"),
    listConnections: vi.fn<CarlCommands["listConnections"]>().mockResolvedValue("connections"),
    manageConnection: vi.fn<CarlCommands["manageConnection"]>().mockResolvedValue("reconnected"),
    setToolAccess: vi.fn<CarlCommands["setToolAccess"]>().mockResolvedValue("access updated"),
    createSchedule: vi.fn<CarlCommands["createSchedule"]>().mockResolvedValue("draft created"),
    listSchedules: vi.fn<CarlCommands["listSchedules"]>().mockResolvedValue("schedules"),
    manageSchedule: vi.fn<CarlCommands["manageSchedule"]>().mockResolvedValue("schedule paused"),
    listScheduleRuns: vi.fn<CarlCommands["listScheduleRuns"]>().mockResolvedValue("runs"),
    scheduleWebhook: vi.fn<CarlCommands["scheduleWebhook"]>().mockResolvedValue("url sent"),
    remember: vi.fn<CarlCommands["remember"]>().mockResolvedValue("fact saved"),
    listMemory: vi.fn<CarlCommands["listMemory"]>().mockResolvedValue("saved facts"),
    editMemory: vi.fn<CarlCommands["editMemory"]>().mockResolvedValue("fact updated"),
    deleteMemory: vi.fn<CarlCommands["deleteMemory"]>().mockResolvedValue("fact deleted"),
    changeSkill: vi.fn<CarlCommands["changeSkill"]>().mockResolvedValue("skill saved"),
  };
  const gate = new ToolGate(true, untrusted);
  return { commands, gate, tools: carlTools(commands, gate) };
}

function executeTool<Input, Output>(
  execute: ToolExecuteFunction<Input, Output, Record<string, never>> | undefined,
  input: NoInfer<Input>,
) {
  if (!execute) throw new Error("Expected the tool to have an executor");
  return execute(input, { toolCallId: "t", messages: [], context: {} });
}

function expectNoCommandCalls(commands: ReturnType<typeof setup>["commands"]) {
  for (const command of Object.values(commands)) {
    expect(command).not.toHaveBeenCalled();
  }
}

it("connects with private access off by default", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.connect.execute, { target: "linear" });
  expect(commands.connect).toHaveBeenCalledExactlyOnceWith({ target: "linear", private: false });
  expect(result).toBe("setup link sent");
});

it("passes the name and explicit private access when connecting", async () => {
  const { commands, tools } = setup();
  const input = { target: "linear", name: "Work Linear", private: true };
  const result = await executeTool(tools.connect.execute, input);
  expect(commands.connect).toHaveBeenCalledExactlyOnceWith(input);
  expect(result).toBe("setup link sent");
});

it("lists connections", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.list_connections.execute, {});
  expect(commands.listConnections).toHaveBeenCalledExactlyOnceWith();
  expect(result).toBe("connections");
});

it("reconnects a connection", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.manage_connection.execute, {
    id: "c_abcdefgh",
    action: "reconnect",
  });
  expect(commands.manageConnection).toHaveBeenCalledExactlyOnceWith({
    id: "c_abcdefgh",
    action: "reconnect",
  });
  expect(result).toBe("reconnected");
});

it("sets tool access for a connection", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.set_tool_access.execute, {
    id: "c_abcdefgh",
    tool: "create_issue",
    access: "deny",
  });
  expect(commands.setToolAccess).toHaveBeenCalledExactlyOnceWith({
    id: "c_abcdefgh",
    tool: "create_issue",
    access: "deny",
  });
  expect(result).toBe("access updated");
});

it("creates a schedule draft", async () => {
  const { commands, tools } = setup();
  const input = { request: "Remind me tomorrow at 9am to send the invoice", model: "gpt-6.1-sol" };
  const result = await executeTool(tools.create_schedule.execute, input);
  expect(commands.createSchedule).toHaveBeenCalledExactlyOnceWith(input);
  expect(result).toBe("draft created");
});

it("lists schedules", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.list_schedules.execute, {});
  expect(commands.listSchedules).toHaveBeenCalledExactlyOnceWith();
  expect(result).toBe("schedules");
});

it("pauses a schedule", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.manage_schedule.execute, {
    id: "abcdef",
    action: "pause",
  });
  expect(commands.manageSchedule).toHaveBeenCalledExactlyOnceWith({
    id: "abcdef",
    action: "pause",
  });
  expect(result).toBe("schedule paused");
});

it.each(["Jan 31", null])("sets the end date to %s", async (endDate) => {
  const { commands, tools } = setup();
  const input = { id: "abcdef", action: "set_end_date", endDate } as const;
  await executeTool(tools.manage_schedule.execute, input);
  expect(commands.manageSchedule).toHaveBeenCalledExactlyOnceWith(input);
});

it.each([
  ["set_task", "Summarize support tickets"],
  ["set_time", "every 30 minutes"],
  ["set_model", "default"],
] as const)("forwards the edit action %s and its value", async (action, value) => {
  const { commands, tools } = setup();
  const input = { id: "abcdef", action, value };
  await executeTool(tools.manage_schedule.execute, input);
  expect(commands.manageSchedule).toHaveBeenCalledExactlyOnceWith(input);
});

it("saves a fact", async () => {
  const { commands, tools } = setup();
  const input = { fact: "The team meets on Mondays" };
  const result = await executeTool(tools.remember.execute, input);
  expect(commands.remember).toHaveBeenCalledExactlyOnceWith(input);
  expect(result).toBe("fact saved");
});

it("lists saved facts", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.list_memory.execute, {});
  expect(commands.listMemory).toHaveBeenCalledExactlyOnceWith();
  expect(result).toBe("saved facts");
});

it("edits a saved fact", async () => {
  const { commands, tools } = setup();
  const result = await executeTool(tools.change_memory.execute, {
    id: 3,
    action: "edit",
    fact: "The team meets on Tuesdays",
  });
  expect(commands.editMemory).toHaveBeenCalledExactlyOnceWith({
    id: 3,
    fact: "The team meets on Tuesdays",
  });
  expect(result).toBe("fact updated");
});

const waiting = "Waiting for a member to approve this call.";

it("holds a disconnect for approval without running a command", async () => {
  const { commands, gate, tools } = setup();
  const args = { id: "c_abcdefgh", action: "disconnect" } as const;
  expect(await executeTool(tools.manage_connection.execute, args)).toBe(waiting);
  expectNoCommandCalls(commands);
  expect(gate.pending).toEqual({ kind: "carl", toolCallId: "t", tool: "manage_connection", args });
});

it("holds a schedule deletion for approval without running a command", async () => {
  const { commands, gate, tools } = setup();
  const args = { id: "abcdef", action: "delete" } as const;
  expect(await executeTool(tools.manage_schedule.execute, args)).toBe(waiting);
  expectNoCommandCalls(commands);
  expect(gate.pending).toMatchObject({ tool: "manage_schedule", args });
});

it("holds a memory deletion and refuses a second Ask call in the same run", async () => {
  const { commands, gate, tools } = setup();
  expect(await executeTool(tools.change_memory.execute, { id: 3, action: "delete" })).toBe(waiting);
  expect(await executeTool(tools.change_memory.execute, { id: 4, action: "delete" })).toContain(
    "only one approval at a time",
  );
  expectNoCommandCalls(commands);
  expect(gate.pending).toMatchObject({ args: { id: 3, action: "delete" } });
});

it("asks before writes after untrusted content but still runs reads", async () => {
  const { commands, gate, tools } = setup(true);
  expect(await executeTool(tools.remember.execute, { fact: "x" })).toBe(waiting);
  expect(await executeTool(tools.list_memory.execute, {})).toBe("saved facts");
  expect(commands.remember).not.toHaveBeenCalled();
  expect(gate.pending).toMatchObject({ tool: "remember", args: { fact: "x" } });
});

it("runs approved destructive calls through the matching command", async () => {
  const { commands } = setup();
  const call = { kind: "carl", toolCallId: "t" } as const;
  await runApprovedCarlCall(commands, {
    ...call,
    tool: "manage_connection",
    args: { id: "c_abcdefgh", action: "disconnect" },
  });
  await runApprovedCarlCall(commands, {
    ...call,
    tool: "manage_schedule",
    args: { id: "abcdef", action: "delete" },
  });
  expect(
    await runApprovedCarlCall(commands, {
      ...call,
      tool: "change_memory",
      args: { id: 3, action: "delete" },
    }),
  ).toBe("fact deleted");
  expect(commands.manageConnection).toHaveBeenCalledWith({
    id: "c_abcdefgh",
    action: "disconnect",
  });
  expect(commands.manageSchedule).toHaveBeenCalledWith({ id: "abcdef", action: "delete" });
  expect(commands.deleteMemory).toHaveBeenCalledWith({ id: 3 });
  expect(() =>
    runApprovedCarlCall(commands, { ...call, tool: "change_memory", args: { id: 0 } }),
  ).toThrow();
});

it("does not run a command when editing memory without a fact", async () => {
  const { commands, tools } = setup();
  await executeTool(tools.change_memory.execute, { id: 3, action: "edit" });
  expectNoCommandCalls(commands);
});

function zodSchema(inputSchema: FlexibleSchema) {
  if (!(inputSchema instanceof z.ZodType)) throw new Error("Expected a Zod input schema");
  return inputSchema;
}

it("rejects an invalid connection ID", () => {
  const { tools } = setup();
  const schema = zodSchema(tools.manage_connection.inputSchema);
  expect(schema.safeParse({ id: "bad-id", action: "reconnect" }).success).toBe(false);
});

it("rejects an invalid schedule ID", () => {
  const { tools } = setup();
  const schema = zodSchema(tools.manage_schedule.inputSchema);
  expect(schema.safeParse({ id: "abc", action: "pause" }).success).toBe(false);
});

it("rejects a non-positive memory ID", () => {
  const { tools } = setup();
  const schema = zodSchema(tools.change_memory.inputSchema);
  expect(schema.safeParse({ id: 0, action: "delete" }).success).toBe(false);
});

it("includes all thirteen tool definitions in the estimate and stays under 4,500 bytes", () => {
  const { tools } = setup();
  const definitions = JSON.parse(carlToolsEstimate) as { name: string }[];
  expect(definitions).toHaveLength(13);
  expect(definitions.map(({ name }) => name).sort()).toEqual(Object.keys(tools).sort());
  expect(new TextEncoder().encode(carlToolsEstimate).byteLength).toBeLessThan(4_500);
});

const skill = {
  action: "save",
  name: "weekly-report",
  scope: "workspace",
  description: "Writes the weekly report.",
  instructions: "Do the work.",
} as const;

it("holds every skill change, so a member sees the exact text first", async () => {
  for (const action of ["save", "delete", "add"] as const) {
    const { commands, gate, tools } = setup();
    const args = { ...skill, action };
    expect(await executeTool(tools.change_skill.execute, args)).toBe(waiting);
    expectNoCommandCalls(commands);
    expect(gate.pending).toEqual({ kind: "carl", toolCallId: "t", tool: "change_skill", args });
  }
});

it("warns on the approval when the task read text from outside", async () => {
  const { commands, gate, tools } = setup(true);
  await executeTool(tools.change_skill.execute, skill);
  const call = gate.pending;
  if (call?.kind !== "carl") throw new Error("Expected a held call");
  expect(call.args).toEqual({
    ...skill,
    warning: expect.stringContaining("other people") as string,
  });
  expect(await runApprovedCarlCall(commands, call)).toBe("skill saved");
  expect(commands.changeSkill).toHaveBeenCalledWith(call.args);
});

it("shows the largest skill a chat can save on the approval, and refuses a larger one", async () => {
  const { gate, tools } = setup(true);
  const instructions = "\n".repeat(12_000);
  await executeTool(tools.change_skill.execute, { ...skill, instructions });
  expect(gate.pending).toMatchObject({ args: { instructions } });
  const schema = zodSchema(tools.change_skill.inputSchema);
  expect(schema.safeParse({ ...skill, instructions: `${instructions}x` }).success).toBe(false);
});
