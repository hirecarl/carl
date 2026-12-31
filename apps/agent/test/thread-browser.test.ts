import {
  SpendLimitError,
  browserLimits,
  memberId,
  microUsd,
  reservationId,
  taskId,
  workspaceId,
} from "@carl/core";
import type { BrowserAction, BrowserAnswer, SpendRequest } from "@carl/core";
import { quoteBrowserCost } from "@carl/metering";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadBrowser } from "../src/browser/thread-browser.js";
import type { BrowserTaskContext } from "../src/browser/thread-browser.js";
import { FakeBrowser } from "./fixtures/fake-browser.js";

const shop = "https://shop.example.com/";
const id = reservationId.parse("reserve-1");
const member = memberId.parse("U_ONE");
const signal = new AbortController().signal;
const start = Date.UTC(2026, 11, 29);
const held = quoteBrowserCost(browserLimits.sessionSeconds + 60);

beforeEach(() => {
  // Page waits stay real; only the clock that prices a session is moved by hand.
  vi.useFakeTimers({ toFake: ["Date"], now: start });
});
afterEach(() => {
  vi.useRealTimers();
});

const link = { button: { kind: "link", name: "Chairs", href: `${shop}chairs`, nearby: "" } };
const button = { kind: "control", name: "Continue", href: "", nearby: "Total $40" };

function setup(pages: FakeBrowser["pages"] = {}) {
  const fake = new FakeBrowser({
    [shop]: { title: "Shop", text: "Two chairs", plan: link },
    [`${shop}chairs`]: { title: "Chairs", text: "Oak chair" },
    ...pages,
  });
  const stored = new Map<string, unknown>();
  const storage = {
    get: vi.fn((key: string) => Promise.resolve(stored.get(key))),
    put: vi.fn((key: string, value: unknown) => {
      stored.set(key, structuredClone(value));
      return Promise.resolve();
    }),
    delete: vi.fn((key: string) => Promise.resolve(stored.delete(key))),
  };
  const calls = {
    claimBrowser: vi.fn(() => Promise.resolve(true)),
    releaseBrowser: vi.fn(() => Promise.resolve()),
    settle: vi.fn<(id: string, amount: number) => Promise<void>>(() => Promise.resolve()),
    release: vi.fn(() => Promise.resolve()),
  };
  const watch = vi.fn<(on: boolean) => Promise<void>>(() => Promise.resolve());
  const reserve = vi.fn((request: SpendRequest) => Promise.resolve({ id, request }));
  const announce = vi.fn(() => Promise.resolve());
  /** A new instance over the same storage is what a restart leaves. */
  const create = () =>
    new ThreadBrowser({
      storage: storage as never,
      binding: () => fake.binding,
      workspace: () => Promise.resolve(calls),
      watch,
      resolves: (host) => Promise.resolve(!host.startsWith("internal.")),
    });
  const context: BrowserTaskContext = {
    id: taskId.parse("task-1"),
    ref: { workspaceId: workspaceId.parse("T1"), channelId: "C1", threadTs: "1.1" },
    memberId: member,
    request: "check shop.example.com",
    billing: { reserve },
    announce,
  };
  const browser = create();
  const task = browser.forTask(context);
  let step = 0;
  const run = (action: BrowserAction, readUntrusted = true) =>
    task.run({ action, toolCallId: `call-${String(++step)}`, readUntrusted }, signal);
  const approve = (answer: BrowserAnswer, toolCallId = `call-${String(step)}`) => {
    if (answer.kind !== "ask")
      throw new Error(`Expected a question, got ${JSON.stringify(answer)}`);
    const { tool, site, args } = answer.ask;
    return browser.approved(
      context,
      { kind: "browser", toolCallId, tool, site, args: { ...args } },
      signal,
    );
  };
  return {
    fake,
    stored,
    calls,
    watch,
    reserve,
    announce,
    create,
    context,
    browser,
    task,
    run,
    approve,
  };
}

it("opens a named site, follows its links and settles the seconds used", async () => {
  const { fake, stored, calls, watch, reserve, announce, browser, task, run, context } = setup();
  expect(task.isOpen()).toBe(false);
  expect(await run({ action: "open", url: shop })).toEqual({
    kind: "page",
    text: `Address: ${shop}\nTitle: Shop\nTwo chairs`,
  });
  expect(task.isOpen()).toBe(true);
  expect(announce).toHaveBeenCalledOnce();
  expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ kind: "sandbox", maxCost: held }));
  expect(await run({ action: "click", ref: 1 })).toMatchObject({
    text: expect.stringContaining("Oak chair") as string,
  });
  // The link's own click never ran.
  expect(fake.acted).toEqual([]);
  expect(await run({ action: "screenshot" })).toMatchObject({ kind: "screenshot" });

  vi.setSystemTime(start + 90_000);
  await browser.close(context.id);
  expect(calls.settle.mock.calls).toEqual([[id, quoteBrowserCost(90)]]);
  expect(calls.releaseBrowser).toHaveBeenCalledWith(id);
  expect(fake.open.size).toBe(0);
  expect(stored.size).toBe(0);
  expect(watch).toHaveBeenLastCalledWith(false);
  await browser.close(context.id);
  expect(calls.settle).toHaveBeenCalledOnce();
  expect(await run({ action: "read" })).toMatchObject({ kind: "note" });
});

it("asks before opening an address the model could have made up after reading a page", async () => {
  const { fake, run, approve } = setup({
    "https://other.example.net/?q=private+note": { title: "Other", text: "Hi" },
  });
  const url = "https://other.example.net/?q=private+note";
  const answer = await run({ action: "open", url });
  expect(answer).toMatchObject({
    kind: "ask",
    ask: { tool: "open_page", site: "other.example.net", args: { address: url } },
  });
  // Nothing is opened or paid while it waits.
  expect(fake.open.size).toBe(0);
  expect(await run({ action: "open", url: `${shop}?q=private` })).toMatchObject({ kind: "ask" });
  expect(await run({ action: "open", url: `${shop}account/delete` }, false)).toMatchObject({
    kind: "ask",
  });
  const done = await approve(answer);
  expect(done).toMatchObject({ untrusted: true });
  expect(done.result).toContain("Untrusted page");
});

it("blocks private addresses, redirects to them and requests from the page", async () => {
  const { fake, run } = setup({
    [`${shop}mirror`]: { title: "", text: "", redirectsTo: "https://127.0.0.1/admin" },
    [`${shop}dns`]: { title: "", text: "", redirectsTo: "https://internal.example.com/" },
  });
  for (const url of [
    "http://shop.example.com/",
    "https://localhost/",
    "https://10.0.0.1/",
    "https://[::1]/",
    "https://shop.example.com:8443/",
    "https://user:pw@shop.example.com/",
    "file:///etc/passwd",
  ])
    expect(await run({ action: "open", url }, false)).toMatchObject({
      kind: "note",
      text: expect.stringContaining("public https") as string,
    });
  expect(fake.open.size).toBe(0);
  expect(await run({ action: "open", url: `${shop}mirror` }, false)).toMatchObject({
    kind: "note",
    text: expect.stringContaining("didn't open") as string,
  });
  expect(await run({ action: "open", url: `${shop}dns` }, false)).toMatchObject({ kind: "note" });
  expect(fake.blocked).toEqual(["https://127.0.0.1/admin", "https://internal.example.com/"]);
  expect(await fake.ask("https://192.168.0.1/x", { resourceType: "XHR" })).toBe(false);
  expect(await fake.ask("http://cdn.example.com/x.js", { resourceType: "Script" })).toBe(false);
  expect(await fake.ask("https://cdn.example.com/x.js", { resourceType: "Script" })).toBe(true);
});

it("shows everything a form sends, and presses it once only after approval", async () => {
  const plan = {
    fills: [{ name: "Email", value: "a@example.com" }],
    others: [{ name: "Topic", value: "Sales" }],
    hidden: 2,
    button: { ...button, name: "Send" },
    sends: { action: `${shop}contact`, method: "POST" },
  };
  const { fake, run, approve } = setup({
    [shop]: { title: "Contact", text: "", plan, leadsTo: `${shop}chairs` },
  });
  await run({ action: "open", url: shop });
  const answer = await run({
    action: "fill",
    fields: [{ ref: 1, value: "a@example.com" }],
    ref: 2,
  });
  expect(answer).toEqual({
    kind: "ask",
    ask: {
      tool: "fill_in_page",
      site: "shop.example.com",
      args: {
        page: shop,
        type_in: "Email: a@example.com",
        press: "Send",
        sends_the_form_to: `${shop}contact (POST)`,
        also_in_the_form: "Topic: Sales",
        hidden_fields: 2,
        text_around_it: "Total $40",
      },
    },
  });
  expect(fake.planned).toEqual([["call-2", 2, [{ ref: 1, value: "a@example.com" }]]]);
  expect(fake.acted).toEqual([]);
  expect((await approve(answer)).result).toContain("did what the member approved");
  expect(fake.acted).toEqual(["call-2"]);
});

it.each([
  ["changed", "Carl did nothing"],
  ["filled", "did not press the button"],
] as const)("tells the model when the page %s after the question", async (act, text) => {
  const { run, approve } = setup({ [shop]: { title: "", text: "", plan: { button }, act } });
  await run({ action: "open", url: shop });
  expect((await approve(await run({ action: "click", ref: 1 }))).result).toContain(text);
});

it("opens a menu alone, but asks when a link or control sounds like it changes something", async () => {
  const { fake, run } = setup();
  await run({ action: "open", url: shop });
  const click = (plan: object) => {
    fake.pages[shop] = { title: "Shop", text: "", plan: { button: { ...button, ...plan } } };
    return run({ action: "click", ref: 1 });
  };
  expect(await click({ kind: "disclosure", name: "Menu" })).toMatchObject({ kind: "page" });
  expect(await fake.ask(`${shop}log`, { method: "POST", resourceType: "XHR" })).toBe(false);
  for (const plan of [
    { kind: "disclosure", name: "Delete" },
    { kind: "link", name: "Unsubscribe", href: `${shop}chairs` },
    { kind: "link", name: "Next", href: `${shop}log-out` },
    { kind: "control", name: "Next" },
    { kind: "field", name: "I agree" },
  ])
    expect(await click(plan)).toMatchObject({ kind: "ask", ask: { tool: "click_on_page" } });
  expect(await click({ kind: "link", href: "https://10.0.0.1/" })).toMatchObject({ kind: "note" });
});

it("refuses card numbers and what the page marks as secret", async () => {
  const { fake, run } = setup({ [shop]: { title: "", text: "", plan: { error: "secret" } } });
  await run({ action: "open", url: shop });
  expect(
    await run({ action: "fill", fields: [{ ref: 1, value: "4242 4242 4242 4242" }] }),
  ).toMatchObject({ kind: "note", text: expect.stringContaining("card numbers") as string });
  expect(fake.planned).toEqual([]);
  fake.pages[shop] = { title: "", text: "", plan: { error: "secret" } };
  expect(await run({ action: "fill", fields: [{ ref: 1, value: "hunter2" }] })).toMatchObject({
    kind: "note",
  });
});

it("gives the page to the member, reads nothing meanwhile, and continues in a new tab", async () => {
  const { fake, run, approve, browser } = setup({
    [`${shop}account?token=abc`]: { title: "Account", text: "Welcome" },
  });
  await run({ action: "open", url: shop });
  const answer = await run({ action: "hand_over", reason: "Please sign in." });
  expect(answer).toMatchObject({
    kind: "ask",
    ask: {
      tool: "take_over_browser",
      site: "shop.example.com",
      args: { reason: "Please sign in." },
    },
  });
  const patterns = fake.commands.findLast(({ method }) => method === "Fetch.enable")?.params;
  expect(JSON.stringify(patterns)).not.toContain('"*"');
  const before = fake.commands.length;
  for (const action of ["read", "screenshot", "back"] as const)
    expect(await run({ action })).toMatchObject({ kind: "note" });
  expect(await run({ action: "click", ref: 1 })).toMatchObject({ kind: "note" });
  expect(await run({ action: "open", url: shop })).toMatchObject({ kind: "note" });
  expect(fake.commands.length).toBe(before);

  expect(await browser.link(member, true)).toMatchObject({ kind: "link" });
  fake.address = `${shop}account?token=abc`;
  const back = await approve(answer);
  expect(back.result).toContain("The member handed the browser back.");
  expect(back.result).toContain("Welcome");
  expect(back.result).not.toContain("token=abc");
  expect(fake.commands).toContainEqual({
    method: "Target.closeTarget",
    params: { targetId: "tab-1" },
  });
  expect(await run({ action: "read" })).toMatchObject({ kind: "page" });
});

it("stays usable when the page the member left can't be opened again", async () => {
  const { fake, run, approve, browser } = setup();
  await run({ action: "open", url: shop });
  const answer = await run({ action: "hand_over" });
  fake.address = "https://10.0.0.1/";
  expect(await approve(answer)).toEqual({
    result: expect.stringContaining("only public https") as string,
    untrusted: false,
  });
  expect(await browser.link(member, true)).toEqual({ kind: "soon" });
});

it("closes the browser when it can't leave the member's tab", async () => {
  const { fake, run, approve, task, calls } = setup();
  await run({ action: "open", url: shop });
  const answer = await run({ action: "hand_over" });
  fake.dropsOn.add("Target.createTarget");
  expect((await approve(answer)).result).toContain("couldn't take the browser back");
  expect(task.isOpen()).toBe(false);
  expect(fake.open.size).toBe(0);
  expect(calls.settle).toHaveBeenCalledOnce();
});

it("closes a browser that was still starting when the member pressed Stop", async () => {
  const { fake, stored, calls, task, reserve } = setup();
  const stop = new AbortController();
  reserve.mockImplementationOnce((request) => {
    stop.abort();
    return Promise.resolve({ id, request });
  });
  const request = { action: { action: "open" as const, url: shop }, toolCallId: "x" };
  await task.run({ ...request, readUntrusted: false }, stop.signal);
  expect(fake.closed).toEqual(["session-1"]);
  expect(fake.commands.some(({ method }) => method === "Page.navigate")).toBe(false);
  expect(calls.settle).toHaveBeenCalledOnce();
  expect(stored.size).toBe(0);
});

it("gives a short link to the member who asked and to nobody else", async () => {
  const { fake, run, browser } = setup();
  expect(await browser.link(member, false)).toEqual({ kind: "closed" });
  await run({ action: "open", url: shop });
  expect(await browser.link(memberId.parse("U_TWO"), false)).toEqual({ kind: "refused" });
  expect(await browser.link(memberId.parse("U_TWO"), true)).toEqual({ kind: "refused" });
  expect(fake.links).toEqual([]);
  expect(await browser.link(member, false)).toMatchObject({ kind: "link" });
  expect(fake.links).toEqual([
    { mode: "tab", targetId: "tab-1", expiresInMs: 60_000, guardrails: { mode: "readonly" } },
  ]);
  // Control comes only once Carl has stopped.
  expect(await browser.link(member, true)).toEqual({ kind: "soon" });
  expect(await run({ action: "read" })).toMatchObject({
    kind: "ask",
    ask: { tool: "take_over_browser" },
  });
  expect(await browser.link(member, true)).toMatchObject({ kind: "link" });
  expect(fake.links[1]).toEqual({ mode: "tab", targetId: "tab-1", expiresInMs: 60_000 });
});

it("stops at the step, page and screenshot limits", async () => {
  const { fake, run } = setup();
  await run({ action: "open", url: shop });
  for (let shot = 0; shot < browserLimits.screenshots; shot++)
    expect(await run({ action: "screenshot" })).toMatchObject({ kind: "screenshot" });
  expect(await run({ action: "screenshot" })).toMatchObject({ kind: "note" });
  for (let step = browserLimits.screenshots + 1; step < browserLimits.steps; step++)
    expect(await run({ action: "read" })).toMatchObject({ kind: "page" });
  expect(await run({ action: "read" })).toMatchObject({
    text: expect.stringContaining("step limit") as string,
  });
  expect(fake.open.size).toBe(1);
});

it("reserves before it starts, and starts nothing without money, a free place or the binding", async () => {
  const poor = setup();
  poor.reserve.mockRejectedValueOnce(new SpendLimitError("member"));
  await expect(poor.run({ action: "open", url: shop })).rejects.toThrow(SpendLimitError);
  expect(poor.stored.size).toBe(0);

  const full = setup();
  full.calls.claimBrowser.mockResolvedValueOnce(false);
  expect(await full.run({ action: "open", url: shop })).toMatchObject({
    text: expect.stringContaining("already has 2 browsers") as string,
  });

  const down = setup();
  down.fake.startStatus = [429];
  expect(await down.run({ action: "open", url: shop })).toMatchObject({
    text: expect.stringContaining("couldn't start") as string,
  });
  for (const { calls, stored, fake } of [full, down]) {
    expect(calls.release).toHaveBeenCalledWith(id);
    expect(calls.settle).not.toHaveBeenCalled();
    expect(stored.size).toBe(0);
    expect(fake.open.size).toBe(0);
  }
  // A retry after the failure works.
  expect(await down.run({ action: "open", url: shop })).toMatchObject({ kind: "page" });
});

it("closes and pays for a browser that a restart left open", async () => {
  const { fake, stored, calls, run, create, browser } = setup();
  await run({ action: "open", url: shop });
  vi.setSystemTime(start + 40_000);
  await browser.check();
  expect(fake.open.size).toBe(1);
  vi.setSystemTime(start + 3_600_000);
  await create().check();
  // 40 seconds until the last sign of life, and the idle minute after it.
  expect(calls.settle.mock.calls).toEqual([[id, quoteBrowserCost(100)]]);
  expect(fake.open.size).toBe(0);
  expect(stored.size).toBe(0);
});

it("closes a browser at its time limit, or when Cloudflare ended it", async () => {
  const late = setup();
  await late.run({ action: "open", url: shop });
  vi.setSystemTime(start + browserLimits.sessionSeconds * 1_000);
  await late.browser.check();
  expect(late.task.isOpen()).toBe(false);
  expect(late.calls.settle).toHaveBeenCalledWith(
    id,
    quoteBrowserCost(browserLimits.sessionSeconds),
  );

  vi.setSystemTime(start);
  const gone = setup();
  await gone.run({ action: "open", url: shop });
  gone.fake.drop();
  await vi.waitFor(() => {
    expect(gone.task.isOpen()).toBe(false);
  });
  expect(await gone.run({ action: "read" })).toMatchObject({
    text: expect.stringContaining("closed") as string,
  });
  await gone.browser.check();
  expect(gone.calls.settle).toHaveBeenCalledOnce();
});

it("keeps the bill until it is paid, and never charges more than it held", async () => {
  const { stored, calls, fake, run, browser, context } = setup();
  await run({ action: "open", url: shop });
  fake.closeStatus = [500];
  calls.settle.mockRejectedValueOnce(new Error("Ledger is down"));
  vi.setSystemTime(start + 10_000);
  await browser.close(context.id);
  expect(stored.size).toBe(1);
  vi.setSystemTime(start + 86_400_000);
  await browser.check();
  // The failed close adds the idle minute; the day in between is not charged.
  expect(calls.settle.mock.lastCall).toEqual([id, quoteBrowserCost(70)]);
  expect(stored.size).toBe(0);
  expect(microUsd(held)).toBeGreaterThan(quoteBrowserCost(70));
});

it("lets one request in a thread use the browser at a time", async () => {
  const { run, browser, context } = setup();
  await run({ action: "open", url: shop });
  const other = browser.forTask({ ...context, id: taskId.parse("task-2") });
  expect(other.isOpen()).toBe(false);
  const request = { action: { action: "open" as const, url: shop }, toolCallId: "x" };
  expect(await other.run({ ...request, readUntrusted: false }, signal)).toMatchObject({
    text: expect.stringContaining("Another request") as string,
  });
});
