import { ValidationError, memberId } from "@carl/core";
import type { PendingCall } from "@carl/core";
import { describe, expect, it } from "vitest";
import { approvalMessage, decidedMessage } from "./approval-blocks.js";

const requester = memberId.parse("U_REQUESTER");
const value = JSON.stringify({ thread: "T1:C1:1.1", id: "a".repeat(32) });
const mcpCall = {
  kind: "mcp",
  toolCallId: "call-1",
  connectionId: "c_aaaaaaaa",
  connectionName: "Metrics",
  tool: "list_reports",
  args: { query: "<b> & q" },
} as const;

describe("approval message", () => {
  it("shows the tool, connection, requester and exact arguments with two buttons", () => {
    const { text, blocks } = approvalMessage({ call: mcpCall, requester, value });
    expect(text).toContain("Carl needs your approval: *List reports* in *Metrics*");
    const json = JSON.stringify(blocks);
    expect(json).toContain("Requested by <@U_REQUESTER>");
    expect(json).toContain("&lt;b&gt; &amp; q");
    expect(blocks.at(-1)).toEqual({
      type: "actions",
      elements: [
        expect.objectContaining({ action_id: "approval:approve", style: "primary", value }),
        expect.objectContaining({ action_id: "approval:reject", style: "danger", value }),
      ],
    });
  });

  it("describes a destructive Carl command in plain words", () => {
    const call = {
      kind: "carl",
      toolCallId: "t",
      tool: "manage_connection",
      args: { id: "c_aaaaaaaa", action: "disconnect" },
    } as const;
    const json = JSON.stringify(approvalMessage({ call, requester, value }).blocks);
    expect(json).toContain("*Disconnect*");
    expect(json).toContain("Disconnect connection c_aaaaaaaa.");
  });

  it("keeps a server's tool name from breaking out of the bold text", () => {
    const call = { ...mcpCall, tool: "list*<!here>`x`" };
    const { text } = approvalMessage({ call, requester, value });
    expect(text).toContain("*List &lt;!here&gt; x *");
  });

  it("replaces the buttons with the decision and refuses oversized input", () => {
    const card = { call: mcpCall, requester, value };
    const approved = decidedMessage(card, { kind: "approved", by: requester });
    expect(JSON.stringify(approved.blocks)).not.toContain("approval:approve");
    expect(approved.text).toContain("Approved by <@U_REQUESTER>");
    expect(decidedMessage(card, { kind: "expired" }).text).toContain("Expired: not run");
    expect(() => approvalMessage({ ...card, value: "x".repeat(2_001) })).toThrow(ValidationError);
    const huge = { ...mcpCall, args: { query: "x".repeat(40_000) } };
    expect(() => approvalMessage({ ...card, call: huge })).toThrow(ValidationError);
  });

  const shown = (args: PendingCall["args"]) => {
    const { blocks } = approvalMessage({ call: { ...mcpCall, args }, requester, value });
    const rich = blocks.find((block) => block.type === "rich_text");
    const lines = (rich?.elements ?? []).map((element) => ({
      type: element.type,
      text: element.elements
        .map((part) => ("text" in part ? part.text : ""))
        .join("")
        .trim(),
    }));
    return { lines, details: blocks.find((block) => block.type === "container") };
  };

  it("shows a calendar event in plain words, with the exact arguments folded below", () => {
    const { lines, details } = shown({
      calendarId: "primary",
      summary: "Carl demo test",
      startTime: "2026-12-17T15:00:00+01:00",
      day: "2026-12-17",
      attendeeEmails: [],
      attendees: [{ email: "a@example.com", optional: true }, { email: "b@example.com" }],
      addGoogleMeetUrl: false,
    });
    expect(lines.map(({ text }) => text)).toEqual([
      "Summary: Carl demo test",
      "Start time: Thursday, December 17, 2026, 3:00 PM (UTC+01:00)",
      "Day: Thursday, December 17, 2026",
      "Attendee emails: None",
      "Attendees: Email: a@example.com, Optional: Yes; Email: b@example.com",
      "Add Google meet URL: No",
      "Calendar ID: primary",
    ]);
    expect(details).toMatchObject({
      title: { text: "Exact details (list_reports)" },
      is_collapsible: true,
      default_collapsed: true,
    });
    expect(JSON.stringify(details)).toContain("2026-12-17T15:00:00+01:00");
  });

  it("keeps a value from passing for another argument", () => {
    const { lines } = shown({
      note: "Hi\nAttendees: None",
      to: ["a@example.com, b@example.com"],
      name: "a\u202eb",
      date: "2026-02-30",
    });
    expect(lines).toEqual([
      { type: "rich_text_section", text: "Note:" },
      { type: "rich_text_quote", text: "Hi\nAttendees: None" },
      { type: "rich_text_section", text: 'To: ["a@example.com, b@example.com"]' },
      { type: "rich_text_section", text: "Name: a\ufffdb" },
      { type: "rich_text_section", text: "Date: 2026-02-30" },
    ]);
  });

  it("says when a value is too long and opens the exact details", () => {
    const { lines, details } = shown({ body: "x".repeat(2_000) });
    expect(lines[0]?.text).toContain("500 more characters in the exact details");
    expect(details).toMatchObject({ default_collapsed: false });
    const big = shown(
      Object.fromEntries(["a", "b", "c", "d", "e"].map((k) => [k, "x".repeat(1_500)])),
    );
    expect(big.lines.map(({ text }) => text).join("").length).toBeLessThan(6_200);
    expect(big.details).toMatchObject({ default_collapsed: false });
    const many = shown(
      Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`key${String(i)}`, i])),
    );
    expect(many.lines.at(-1)?.text).toBe("1 more in the exact details.");
    expect(many.details).toMatchObject({ default_collapsed: false });
  });
});
