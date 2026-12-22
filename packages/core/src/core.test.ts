import { describe, expect, it } from "vitest";
import { pendingCall } from "./agent/approval.js";
import { mcpCatalogEntry } from "./mcp/contracts.js";
import {
  ToolGate,
  ValidationError,
  addMicroUsd,
  approvalArgumentChunks,
  createLogger,
  decideCarlToolPolicy,
  decideToolPolicy,
  formatUsd,
  formatUsdCents,
  isKnownRead,
  microUsd,
  redact,
  subtractMicroUsd,
  usd,
} from "./index.js";
import type { CarlToolName, PolicyConnection, PolicyTool, ToolPolicy } from "./index.js";

describe("micro-USD", () => {
  it("uses exact amounts and preserves every decimal when formatting", () => {
    expect(usd("1.234567")).toBe(1_234_567);
    expect(formatUsd(usd("1.2345"))).toBe("$1.2345");
    expect(formatUsd(usd(10))).toBe("$10.00");
    expect(formatUsdCents(usd("1.234999"))).toBe("$1.23");
    expect(formatUsdCents(usd("0.005"))).toBe("$0.01");
    expect(formatUsdCents(usd(0))).toBe("$0.00");
    expect(addMicroUsd(microUsd(1), microUsd(2))).toBe(3);
    expect(() => usd("0.0000001")).toThrow(ValidationError);
    expect(() => microUsd(1.5)).toThrow(ValidationError);
    expect(() => subtractMicroUsd(microUsd(0), microUsd(1))).toThrow(ValidationError);
    expect(() => addMicroUsd(microUsd(Number.MAX_SAFE_INTEGER), microUsd(1))).toThrow(
      ValidationError,
    );
  });
});

describe("log redaction", () => {
  it("redacts sensitive fields and credential values at any depth", () => {
    const protectedKeys = [
      "token",
      "secret",
      "key",
      "authorization",
      "password",
      "text",
      "prompt",
      "botToken",
      "STRIPE_WEBHOOK_SECRET",
      "api_key",
    ];
    const fields = Object.fromEntries(protectedKeys.map((key) => [key, "sensitive content"]));
    const credentials = ["xoxb-fake", "sk-fake", "sk-ant-fake", "whsec_fake", "rk_fake"];
    const lines: string[] = [];
    const logger = createLogger((line) => {
      lines.push(line);
    });
    logger.debug("ignored");
    logger.info("task_finished", {
      nested: [fields, ...credentials],
      error: new Error("message text"),
    });

    expect(lines).toHaveLength(1);
    const found: unknown = JSON.parse(lines[0] ?? "");
    expect(found).toEqual({
      level: "info",
      event: "task_finished",
      fields: {
        nested: [
          Object.fromEntries(protectedKeys.map((key) => [key, "[REDACTED]"])),
          ...credentials.map(() => "[REDACTED]"),
        ],
        error: { name: "Error" },
      },
    });

    const cycle: { self?: object } = {};
    cycle.self = cycle;
    expect(redact(cycle)).toEqual({ self: "[Circular]" });
  });
});

describe("connection tool policy", () => {
  const read = { destructiveHint: false, usableSchema: true, access: null } as const;
  const clean = { readUntrusted: false };
  const custom = { preset: null };
  const linear = { preset: "linear" } as const;
  it.each<[string, PolicyTool, PolicyConnection, ToolPolicy]>([
    [
      "custom tool with readOnlyHint is still ask",
      { ...read, name: "list_reports" },
      custom,
      "ask",
    ],
    ["preset curated tool is auto", { ...read, name: "list_issues" }, linear, "auto"],
    ["preset tool off the curated list asks", { ...read, name: "create_issue" }, linear, "ask"],
    [
      "admin-allowed custom tool is auto",
      { ...read, name: "list_reports", access: "allow" },
      custom,
      "auto",
    ],
    [
      "admin-allowed preset tool is auto",
      { ...read, name: "create_issue", access: "allow" },
      linear,
      "auto",
    ],
    [
      "destructive tool asks even when allowed",
      { ...read, name: "list_issues", destructiveHint: true, access: "allow" },
      linear,
      "ask",
    ],
    ["denied tool is off", { ...read, name: "list_issues", access: "deny" }, linear, "off"],
    [
      "tool without a usable schema is off",
      { ...read, name: "list_issues", usableSchema: false, access: "allow" },
      linear,
      "off",
    ],
  ])("%s", (_label, tool, connection, expected) => {
    expect(decideToolPolicy(tool, connection, clean)).toBe(expected);
  });

  it("allows only curated arguments on a clean task, with no project moves on updates", () => {
    const trusted = { readUntrusted: false, grantUntrusted: false };
    const tool = { ...read, name: "save_issue", access: "always" } as const;
    expect(
      decideToolPolicy(tool, linear, trusted, {
        title: "Fix login",
        team: "Engineering",
        project: "Login",
      }),
    ).toBe("auto");
    expect(decideToolPolicy(tool, linear, trusted, { id: "ENG-1", state: "Done" })).toBe("auto");
    for (const args of [
      { id: "ENG-1", project: "Different project" },
      { id: "ENG-1", team: "Different team" },
      { id: "ENG-1", parentId: "ENG-2" },
      { id: "ENG-1", delegate: "agent" },
      { id: "ENG-1", comment: "Done" },
    ]) {
      expect(decideToolPolicy(tool, linear, trusted, args)).toBe("ask");
    }
    expect(
      decideToolPolicy({ ...tool, name: "update_tasks" }, { preset: "asana" }, trusted, {}),
    ).toBe("ask");
  });

  it("keeps known reads auto and writes ask after untrusted content", () => {
    const untrusted = { readUntrusted: true };
    expect(decideToolPolicy({ ...read, name: "list_issues" }, linear, untrusted)).toBe("auto");
    expect(decideToolPolicy({ ...read, name: "create_issue" }, linear, untrusted)).toBe("ask");
  });

  it("limits an admin's allow to read-only tools when outside text started the run", () => {
    const outside = { readUntrusted: false, outsideTrigger: true };
    const allowed = { ...read, name: "save_report", access: "allow" } as const;
    expect(decideToolPolicy(allowed, custom, outside)).toBe("ask");
    expect(decideToolPolicy({ ...allowed, readOnlyHint: true }, custom, outside)).toBe("auto");
    expect(
      decideToolPolicy({ ...read, name: "save_report", readOnlyHint: true }, custom, outside),
    ).toBe("ask");
    expect(decideToolPolicy({ ...read, name: "list_issues" }, linear, outside)).toBe("auto");
    const granted = { ...read, name: "save_issue", access: "always" } as const;
    const args = { title: "Fix login" };
    const trusted = { readUntrusted: false, grantUntrusted: false };
    expect(decideToolPolicy(granted, linear, trusted, args)).toBe("auto");
    expect(decideToolPolicy(granted, linear, { ...trusted, outsideTrigger: true }, args)).toBe(
      "ask",
    );
  });

  it("counts only usable preset reads as known reads", () => {
    expect(isKnownRead({ ...read, name: "list_issues" }, linear)).toBe(true);
    expect(isKnownRead({ ...read, name: "create_issue", access: "allow" }, linear)).toBe(false);
    expect(isKnownRead({ ...read, name: "list_reports", access: "allow" }, custom)).toBe(false);
    expect(isKnownRead({ ...read, name: "list_issues", destructiveHint: true }, linear)).toBe(
      false,
    );
    expect(isKnownRead({ ...read, name: "list_issues", access: "deny" }, linear)).toBe(false);
    expect(isKnownRead({ ...read, name: "list_issues", usableSchema: false }, linear)).toBe(false);
  });
});

describe("Carl tool policy", () => {
  it.each<[CarlToolName, string | undefined, boolean, ToolPolicy]>([
    ["list_connections", undefined, true, "auto"],
    ["list_schedules", undefined, true, "auto"],
    ["list_memory", undefined, true, "auto"],
    ["manage_connection", "disconnect", false, "ask"],
    ["manage_schedule", "delete", false, "ask"],
    ["change_memory", "delete", false, "ask"],
    ["manage_connection", "reconnect", false, "auto"],
    ["manage_schedule", "pause", false, "auto"],
    ["change_memory", "edit", false, "auto"],
    ["connect", undefined, false, "auto"],
    ["remember", undefined, false, "auto"],
    ["remember", undefined, true, "ask"],
    ["create_schedule", undefined, true, "ask"],
    ["manage_connection", "disable", true, "ask"],
  ])("%s %s after untrusted=%s is %s", (tool, action, readUntrusted, expected) => {
    expect(decideCarlToolPolicy(tool, action, { readUntrusted })).toBe(expected);
  });
});

describe("tool gate", () => {
  const call = { kind: "carl", toolCallId: "t1", tool: "remember", args: { fact: "x" } } as const;

  it("holds the first Ask call and refuses a second one", () => {
    const gate = new ToolGate(true);
    expect(gate.readUntrusted).toBe(false);
    expect(gate.hold(call)).toBe("Waiting for a member to approve this call.");
    expect(gate.hold({ ...call, toolCallId: "t2" })).toContain("only one approval at a time");
    expect(gate.pending).toEqual(call);
    gate.markUntrusted();
    expect(gate.readUntrusted).toBe(true);
  });

  it("refuses without pausing when approvals aren't available", () => {
    const gate = new ToolGate(false);
    expect(gate.hold(call)).toBe("This action needs approval, which isn't available here.");
    expect(gate.pending).toBeUndefined();
  });

  it("refuses arguments too large to show and escapes Slack control characters", () => {
    const gate = new ToolGate(true);
    expect(gate.hold({ ...call, args: { fact: "x".repeat(30_000) } })).toBe(
      "The arguments are too large to show for approval.",
    );
    expect(gate.pending).toBeUndefined();
    expect(approvalArgumentChunks({ fact: "<@U1> & co" })).toEqual([
      '{\n  "fact": "&lt;@U1&gt; &amp; co"\n}',
    ]);
    const chunks = approvalArgumentChunks({ fact: "&".repeat(5_000) }) ?? [];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2_892 && !/&(?!amp;)/.test(chunk))).toBe(true);
  });
});

it("reads stored approvals and catalog entries with a removed preset", () => {
  const stored = { connectionId: "c_aaaaaaaa", preset: "removed-preset" };
  expect(
    pendingCall.parse({
      ...stored,
      kind: "mcp",
      toolCallId: "call-1",
      tool: "create_draft",
      connectionName: "Mail",
      args: {},
    }),
  ).toMatchObject({ preset: undefined, tool: "create_draft" });
  expect(
    mcpCatalogEntry.parse({
      ...stored,
      name: "Mail",
      summary: "Email",
      private: true,
    }),
  ).toMatchObject({ preset: undefined, name: "Mail" });
});
