import { describe, expect, it } from "vitest";
import { ToolGate, resumedMessages } from "./approval.js";
import type { PendingCall } from "./approval.js";
import { approvedCalls, maxEmailCopies } from "./email-group.js";

type McpCall = Extract<PendingCall, { kind: "mcp" }>;

function send(id: string, args: McpCall["args"] = {}, over: Partial<McpCall> = {}): McpCall {
  return {
    kind: "mcp",
    toolCallId: id,
    connectionId: "c_aaaaaaaa",
    preset: "gmail",
    connectionName: "gmail",
    tool: "send_message",
    args: { to: [`${id}@example.com`], subject: "Launch", body: "Hi", ...args },
    ...over,
  };
}

function ids(gate: ToolGate) {
  const held = gate.pending;
  return held?.kind === "mcp" ? approvedCalls(held).map(({ toolCallId }) => toolCallId) : [];
}

describe("grouped email approval", () => {
  it("adds copies that differ only in recipients and body", () => {
    const gate = new ToolGate(true);
    gate.hold(send("a"));
    gate.hold(send("b", { body: "Hello B", to: ["b@example.com"], cc: ["boss@example.com"] }));
    expect(ids(gate)).toEqual(["a", "b"]);
  });

  it.each([
    ["another subject", send("b", { subject: "Other" })],
    ["another connection", send("b", {}, { connectionId: "c_bbbbbbbb" })],
    ["another tool", send("b", {}, { tool: "create_draft" })],
    ["another preset", send("b", {}, { preset: undefined })],
    ["an attachment", send("b", { attachments: [{ filename: "a.pdf" }] })],
    ["an unknown argument", send("b", { replyTo: "x@example.com" })],
    ["no recipient", send("b", { to: [] })],
    ["a Carl command", { kind: "carl", toolCallId: "b", tool: "change_memory", args: {} } as const],
  ])("keeps %s out", (_reason, call) => {
    const gate = new ToolGate(true);
    gate.hold(send("a"));
    expect(gate.hold(call)).toContain("only one approval");
    expect(ids(gate)).toEqual(["a"]);
  });

  it("never groups tools other than Gmail sends and drafts", () => {
    const gate = new ToolGate(true);
    gate.hold(send("a", {}, { tool: "trash_message" }));
    expect(gate.hold(send("b", {}, { tool: "trash_message" }))).toContain("only one approval");
  });

  it("leaves out a repeated email and everything past the limit", () => {
    const gate = new ToolGate(true);
    gate.hold(send("0"));
    expect(gate.hold(send("again", { to: ["0@example.com"] }))).toContain("already waiting");
    for (let i = 1; i < maxEmailCopies; i++) gate.hold(send(String(i)));
    expect(gate.hold(send("over"))).toContain("at most 10");
    expect(ids(gate)).toHaveLength(maxEmailCopies);
  });

  it("stops before the emails are too large to show", () => {
    const gate = new ToolGate(true);
    const body = "x".repeat(10_000);
    gate.hold(send("a", { body }));
    gate.hold(send("b", { body }));
    expect(gate.hold(send("c", { body }))).toContain("too large");
    expect(ids(gate)).toEqual(["a", "b"]);
  });

  it("replaces every covered call's placeholder and no other", () => {
    const part = (toolCallId: string) => ({
      type: "tool-result" as const,
      toolCallId,
      toolName: "call_tool",
      output: { type: "text" as const, value: "Waiting" },
    });
    const messages = resumedMessages(
      {
        kind: "mcp",
        messages: [{ role: "tool", content: [part("a"), part("b"), part("c")] }],
        toolCallId: "a",
        stepsUsed: 1,
        calls: 2,
        readUntrusted: false,
      },
      "sent a",
      { a: "sent a", b: "sent b" },
    );
    expect(JSON.stringify(messages)).toContain("sent a");
    expect(JSON.stringify(messages)).toContain("sent b");
    expect(JSON.stringify(messages).match(/Waiting/g)).toHaveLength(1);
  });
});
