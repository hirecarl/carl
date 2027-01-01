import { expect, it, vi } from "vitest";
import { createLogger, describePendingCall, taskId } from "../index.js";
import type { PageStore } from "../pages.js";
import { ToolGate } from "./approval.js";
import { Attachments } from "./file-tools.js";
import { pageToolsEstimate, taskPages } from "./page-tools.js";

function setup(isPrivate = false) {
  const pages = {
    publish: vi
      .fn<PageStore["publish"]>()
      .mockResolvedValue({ text: "Page abc234", published: true, used: ["chart.png"] }),
    read: vi.fn<PageStore["read"]>().mockResolvedValue("content"),
    change: vi.fn<PageStore["change"]>().mockResolvedValue({ kind: "done", text: "Changed." }),
  };
  const attachments = new Attachments();
  const gate = new ToolGate(true);
  const log = vi.fn();
  const task = { id: taskId.parse("t") };
  const { tools } = taskPages(
    { pages, logger: createLogger(log) },
    { task, attachments, gate, isPrivate: () => isPrivate },
  );
  const options = { toolCallId: "call_1", messages: [], context: {} };
  if (!("publish_page" in tools)) throw new Error("Expected page tools");
  return { pages, attachments, gate, log, tools, options };
}

it("offers nothing where pages aren't set up", () => {
  const gate = new ToolGate(true);
  const task = { id: taskId.parse("t") };
  const logger = createLogger(vi.fn());
  expect(taskPages({ logger }, { task, attachments: new Attachments(), gate })).toEqual({
    tools: {},
    estimate: "",
    instructions: [],
  });
  expect(pageToolsEstimate.length).toBeLessThan(3_000);
});

it("publishes a file with its images, and doesn't attach them to the reply as well", async () => {
  const { pages, attachments, tools, options } = setup(true);
  const bytes = new TextEncoder().encode("<h1>Report</h1>");
  for (const filename of ["report.html", "chart.png", "data.csv"])
    attachments.add({ filename, title: filename, bytes });
  const input = { title: "Report", file: "report.html" };
  const text = await tools.publish_page.execute(input, options);
  expect(text).toContain("no longer attached to the reply: chart.png, report.html");
  expect(pages.publish).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Report", html: "<h1>Report</h1>", private: true }),
  );
  expect(attachments.files.map(({ filename }) => filename)).toEqual(["data.csv"]);
  expect(await tools.publish_page.execute({ title: "x", file: "no.html" }, options)).toBe(
    "This reply has no file named no.html.",
  );
});

it("holds a change that needs approval, and runs the others", async () => {
  const { pages, gate, tools, options } = setup();
  const change = { action: "stop_public" as const, id: "abc234" };
  expect(await tools.change_page.execute(change, options)).toBe("Changed.");
  expect(gate.pending).toBeUndefined();

  const args = { warning: "This makes the page public.", action: "share_public", id: "abc234" };
  pages.change.mockResolvedValue({ kind: "ask", args });
  await tools.change_page.execute({ action: "share_public", id: "abc234" }, options);
  const held = { kind: "page" as const, toolCallId: "call_1", tool: "change_page" as const, args };
  expect(gate.pending).toEqual(held);
  expect(describePendingCall(held)).toEqual({ tool: "share_page_publicly" });
});

it("treats a page it read as untrusted, and hides why a call failed", async () => {
  const { pages, gate, log, tools, options } = setup();
  const untrusted = vi.spyOn(gate, "markUntrusted");
  await tools.read_page.execute({ id: "abc234", offset: 0 }, options);
  expect(untrusted).toHaveBeenCalledOnce();
  pages.read.mockRejectedValue(new Error("secret page text"));
  expect(await tools.read_page.execute({ id: "abc234", offset: 0 }, options)).toContain(
    "couldn't reach the pages",
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("secret page text");
});
