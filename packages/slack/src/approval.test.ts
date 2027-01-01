import { ValidationError, memberId } from "@carl/core";
import type { PendingCall } from "@carl/core";
import { describe, expect, it } from "vitest";
import { approvalMessage, decidedMessage } from "./approval-blocks.js";
import { browserOpenedMessage, liveBrowserModal } from "./browser-blocks.js";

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

describe("approval previews", () => {
  const mail = {
    ...mcpCall,
    preset: "gmail",
    tool: "send_message",
    args: {
      to: ["to@example.com"],
      cc: ["cc@example.com"],
      bcc: ["bcc@example.com"],
      subject: "Status",
      body: "<@U123> <!channel> <https://example.com|click>",
      attachments: [{ filename: "notes.txt", content: "eA==" }],
    },
  } satisfies PendingCall;
  const calendar = {
    ...mcpCall,
    preset: "google-calendar",
    tool: "create_event",
    args: {
      summary: "Review",
      startTime: "2026-12-22T10:00:00",
      endTime: "2026-12-22T11:00:00",
      timeZone: "Africa/Lagos",
      location: "Room 1",
      googleMeetUrl: "https://meet.google.com/example",
      attendees: [{ email: "guest@example.com", optionalAttendee: true }],
      description: "Bring notes",
    },
  } satisfies PendingCall;
  const card = (call: PendingCall) => ({ call, requester, value });

  it.each(["send_message", "create_draft"])("previews Gmail %s with literal body text", (tool) => {
    const { blocks } = approvalMessage(card({ ...mail, tool }));
    const preview = JSON.stringify(blocks.slice(1, 7));
    expect(preview).toContain("to@example.com");
    expect(preview).toContain("cc@example.com");
    expect(preview).toContain("bcc@example.com");
    expect(preview).toContain("Status");
    expect(preview).toContain("&lt;@U123&gt; &lt;!channel&gt; &lt;https://example.com|click&gt;");
    expect(preview).toContain("notes.txt");
    expect(blocks[7]).toMatchObject({
      title: { text: "Show all arguments" },
      default_collapsed: false,
    });
  });

  it("previews a timed Calendar event", () => {
    const { blocks } = approvalMessage(card(calendar));
    const preview = JSON.stringify(blocks.slice(1, 7));
    for (const value of [
      "Review",
      "2026-12-22T10:00:00 to 2026-12-22T11:00:00 (Africa/Lagos)",
      "Room 1",
      "https://meet.google.com/example",
      "guest@example.com",
      "Bring notes",
    ]) {
      expect(preview).toContain(value);
    }
    expect(blocks[7]).toMatchObject({ default_collapsed: false });
  });

  it("shows both raw dates for an all-day Calendar event", () => {
    const call = {
      ...calendar,
      args: { ...calendar.args, allDay: true, startTime: "2026-12-22", endTime: "2026-12-23" },
    };
    expect(JSON.stringify(approvalMessage(card(call)).blocks[2])).toContain(
      "All day, 2026-12-22 – 2026-12-23",
    );
  });

  it("keeps the raw times and opens exact arguments when allDay conflicts with timestamps", () => {
    const { blocks } = approvalMessage(
      card({
        ...calendar,
        args: {
          summary: "Review",
          startTime: calendar.args.startTime,
          endTime: calendar.args.endTime,
          allDay: true,
        },
      }),
    );
    const when = blocks[2];
    expect(when?.type === "section" && when.text?.text).toContain(
      "2026-12-22T10:00:00 to 2026-12-22T11:00:00",
    );
    expect(blocks.find((block) => block.type === "container")).toMatchObject({
      default_collapsed: false,
    });
  });

  it("previews the earlier Calendar shape with a day and no end time", () => {
    const args = { summary: "Review", startTime: "2026-12-17T15:00:00+01:00", day: "2026-12-17" };
    const { blocks } = approvalMessage(card({ ...calendar, args }));
    expect(JSON.stringify(blocks.slice(1, 4))).toContain("Starts 2026-12-17T15:00:00+01:00");
    const day = blocks[3];
    expect(day?.type === "section" && day.text?.text).toContain("*Day*");
    const withExtra = approvalMessage(card({ ...calendar, args: { ...args, futureKey: true } }));
    expect(withExtra.blocks[4]).toMatchObject({ default_collapsed: false });
  });

  it.each([",", ";", "<", ">", "\n"])(
    "shows list boundaries and opens exact arguments for %j",
    (separator) => {
      const item = `a${separator} b`;
      for (const call of [
        { ...mail, args: { to: [item], cc: [item], bcc: [item], subject: "Status", body: "Hi" } },
        { ...mail, tool: "create_draft", args: { attachments: [{ filename: item }] } },
        {
          ...calendar,
          args: {
            summary: "Review",
            startTime: calendar.args.startTime,
            endTime: calendar.args.endTime,
            attendees: [{ email: item }],
          },
        },
      ]) {
        const { blocks } = approvalMessage(card(call));
        const exact = blocks.find((block) => block.type === "container");
        expect(exact).toMatchObject({ default_collapsed: false });
        const fields = blocks.slice(
          1,
          blocks.findIndex((block) => block.type === "container"),
        );
        expect(JSON.stringify(fields)).toContain(
          JSON.stringify(
            JSON.stringify([item]).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
          ).slice(1, -1),
        );
      }
    },
  );

  it("shares one budget across preview fields and keeps exact JSON literal", () => {
    const long = "x".repeat(1_500);
    const args = {
      to: [long],
      cc: [long],
      bcc: [long],
      subject: long,
      body: long,
      htmlBody: ":wave:" + long,
    };
    const { blocks } = approvalMessage(card({ ...mail, args }));
    const preview = blocks.slice(
      1,
      blocks.findIndex((block) => block.type === "container"),
    );
    const size = preview.reduce(
      (total, block) => total + (block.type === "section" ? (block.text?.text.length ?? 0) : 0),
      0,
    );
    expect(size).toBeLessThanOrEqual(6_000);
    const exact = blocks.find((block) => block.type === "container");
    expect(exact).toMatchObject({ default_collapsed: false });
    const literal = exact?.child_blocks.find(
      (block) => block.type === "section" && block.text?.text.includes(":wave:"),
    );
    expect(literal).toMatchObject({ text: { type: "plain_text", emoji: false } });
  });

  it("shows Calendar guest changes and the target event", () => {
    const call = {
      ...calendar,
      tool: "update_event",
      args: {
        eventId: "event-1",
        addedAttendees: [{ email: "new@example.com" }],
        removedAttendeeEmails: ["old@example.com"],
      },
    };
    const preview = JSON.stringify(approvalMessage(card(call)).blocks.slice(1, 4));
    expect(preview).toContain("new@example.com");
    expect(preview).toContain("old@example.com");
    expect(preview).toContain("event-1");
  });

  it.each([
    { ...mail, tool: "unknown_tool" },
    { ...mail, args: { ...mail.args, to: 42 } },
    { ...mail, args: { ...mail.args, draftId: "existing-draft" } },
    { ...calendar, args: { ...calendar.args, startTime: "tomorrow" } },
  ])("uses the existing card for unsupported calls", (call) => {
    expect(approvalMessage(card(call))).toEqual(
      approvalMessage(card({ ...call, preset: undefined })),
    );
  });

  it("trims after accounting for escaping, stays within Slack limits, and retains the preview", () => {
    const request = card({ ...mail, args: { ...mail.args, body: "&".repeat(4_000) } });
    const { blocks } = approvalMessage(request);
    expect(JSON.stringify(blocks[5])).toContain("… (3700 more characters)");
    const exact = blocks.find((block) => block.type === "container");
    const all = [...blocks, ...(exact?.child_blocks ?? [])];
    expect(all.length).toBeLessThanOrEqual(50);
    for (const block of all) {
      if (block.type === "section") expect(block.text?.text.length).toBeLessThanOrEqual(3_000);
    }
    for (const kind of ["approved", "rejected"] as const) {
      expect(decidedMessage(request, { kind, by: requester }).blocks.slice(0, -1)).toEqual(
        blocks.slice(0, -2),
      );
    }
  });
});

describe("grouped email approval", () => {
  const call = {
    kind: "mcp",
    toolCallId: "1",
    connectionId: "c_aaaaaaaa",
    preset: "gmail",
    connectionName: "gmail",
    tool: "send_message",
    args: { to: ["a@example.com"], subject: "Launch", body: "Hi <!channel>\u202e" },
    copies: [
      {
        toolCallId: "2",
        args: { to: ["b@example.com, c@example.com"], subject: "Launch", body: "y".repeat(5_000) },
      },
    ],
  } as const satisfies PendingCall;

  it("lists every recipient and holds each email in full, as plain text", () => {
    const { blocks } = approvalMessage({ call, requester, value });
    const containers = blocks.filter(({ type }) => type === "container");
    expect(containers).toHaveLength(2);
    const json = JSON.stringify(blocks);
    expect(json).toContain("2 separate emails");
    expect(json).toContain("a@example.com");
    expect(json).toContain('[\\"b@example.com, c@example.com\\"]');
    expect(json).toContain("Hi <!channel>[U+202E]");
    expect(json.match(/y/g)?.length).toBeGreaterThanOrEqual(5_000);
    expect(json).not.toContain('"mrkdwn","text":"Hi');
    const decided = decidedMessage({ call, requester, value }, { kind: "approved", by: requester });
    expect(JSON.stringify(decided.blocks)).toContain("b@example.com");
  });

  it("refuses a group it can't show in full", () => {
    const bad = { ...call, copies: [{ toolCallId: "2", args: { draftId: "d" } }] };
    expect(() => approvalMessage({ call: bad, requester, value })).toThrow(ValidationError);
  });
});

describe("spreadsheet previews", () => {
  const sheet = (tool: string, args: Extract<PendingCall, { kind: "mcp" }>["args"]) => {
    const call = { ...mcpCall, connectionName: "Sheets", tool, args };
    return JSON.stringify(approvalMessage({ call, requester, value }).blocks);
  };
  const target = { spreadsheetId: "abc123", range: "'Q4 plan'!Z2:AA3" };

  it("names each cell and its new value", () => {
    const json = sheet("update_values", {
      ...target,
      values: [
        ["Total", 12],
        ["", null],
      ],
    });
    for (const line of ['Z2: \\"Total\\"', "AA2: 12", "Z3: cleared", "AA3: unchanged"]) {
      expect(json).toContain(line);
    }
    expect(json).toContain("Show all arguments");
  });

  it("counts appended rows and shows formulas and inserted rows", () => {
    expect(sheet("append_values", { ...target, values: [["a"]] })).toContain("New row 1, column 1");
    expect(sheet("update_formulas", { ...target, formulas: [["=SUM(A1:A2)"]] })).toContain(
      "New formulas",
    );
    const inserted = sheet("insert_dimension", {
      spreadsheetId: "abc123",
      sheetId: 0,
      dimension: "ROWS",
      startIndex: 2,
      endIndex: 5,
    });
    expect(inserted).toContain("3 rows, at row 3");
  });

  it("lists the ranges whose values are cleared", () => {
    const json = sheet("batch_clear_values", {
      spreadsheetId: "abc123",
      ranges: ["Sheet1!A1:B2", "Notes"],
    });
    expect(json).toContain("Clear values in");
    expect(json).toContain("Sheet1!A1:B2");
    expect(json).toContain("Notes");
  });

  it("opens the full arguments when the cells don't all fit", () => {
    const values = Array.from({ length: 400 }, () => ["x".repeat(20)]);
    const json = sheet("update_values", { ...target, range: "A1", values });
    expect(json).toContain("New values (continued)");
    expect(json).toContain('"default_collapsed":false');
  });

  it("keeps the plain argument list for any other shape", () => {
    const json = sheet("update_values", { ...target, values: [["a"]], valueInputOption: "RAW" });
    expect(json).toContain("Exact details (update_values)");
    expect(json).not.toContain("New values");
  });
});

describe("browser messages", () => {
  const browserCall = {
    kind: "browser",
    toolCallId: "call-1",
    tool: "fill_in_page",
    site: "shop.example.com",
    args: { type_in: "Email: a@example.com", press: "Send", sends_the_form_to: "https://x.test/" },
  } as const;

  it("shows the site, the action and what is sent, with ten minutes to decide", () => {
    const { text, blocks } = approvalMessage({ call: browserCall, requester, value });
    expect(text).toContain("*Fill in page* in *shop.example.com*");
    const json = JSON.stringify(blocks);
    for (const part of ["a@example.com", "Send", "https://x.test/", "expires in 10 minutes"])
      expect(json).toContain(part);
    expect(json).not.toContain("Always allow");
  });

  it("asks the requester to take over, and says how it ended", () => {
    const call = {
      ...browserCall,
      tool: "take_over_browser",
      args: { reason: "Sign in <!channel>" },
    } as const;
    const card = { call, requester, value };
    const json = JSON.stringify(approvalMessage(card).blocks);
    for (const part of [
      "browser:control",
      "approval:approve",
      "approval:reject",
      "&lt;!channel&gt;",
    ])
      expect(json).toContain(part);
    expect(decidedMessage(card, { kind: "approved", by: requester }).text).toContain("handed back");
    expect(decidedMessage(card, { kind: "rejected", by: requester }).text).toContain("closed by");
    expect(decidedMessage(card, { kind: "expired" }).text).toContain("nobody handed it back");
  });

  it("keeps the live link out of the thread and in the member's own modal", () => {
    expect(JSON.stringify(browserOpenedMessage(value))).not.toContain("http");
    const url = "https://live.browser.run/ui/view?jwt=x";
    expect(JSON.stringify(liveBrowserModal(url, true))).toContain("You have control");
    expect(JSON.stringify(liveBrowserModal(url, false))).toContain(url);
  });
});
