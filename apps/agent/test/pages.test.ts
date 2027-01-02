import { memberId, orgId, pageLimits, workspaceId } from "@carl/core";
import type { MemberId, PageDraft } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import {
  applyD1Migrations,
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectionsApi } from "../src/connections-api.js";
import worker from "../src/index.js";
import { pageCommand } from "../src/pages/commands.js";

const network = setupNetwork();
const hosted = Boolean(env.DB);
const origin = "https://carl-pages.test";
const ada = memberId.parse("U_ADA");
const ben = memberId.parse("U_BEN");
const cleo = memberId.parse("U_CLEO");
const guest = memberId.parse("U_GUEST");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** The one workspace self-hosted Carl is installed in: the one whose link a test opens. */
let selfHosted = "T_NONE";

beforeAll(async () => {
  if (env.DB && env.TEST_MIGRATIONS) await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  network.enable();
});
afterAll(() => {
  network.disable();
});
beforeEach(() => {
  network.resetHandlers();
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const body = await request.formData();
      const field = (key: string) => z.string().safeParse(body.get(key)).data ?? "";
      if (params.method === "users.info") {
        const id = field("user");
        const user = { id, is_admin: id === ada, is_restricted: id === guest };
        return HttpResponse.json({ ok: true, user });
      }
      if (params.method === "conversations.info") {
        const id = field("channel");
        const channel = {
          id,
          name: "x",
          is_channel: true,
          is_private: id !== "CPUBLIC",
          is_member: true,
          is_archived: false,
        };
        return id === "CPUBLIC" || id === "CPRIVATE"
          ? HttpResponse.json({ ok: true, channel })
          : HttpResponse.json({ ok: false, error: "channel_not_found" });
      }
      return HttpResponse.json({ ok: true, user_id: "U_CARL", team_id: selfHosted, ts: "1.0" });
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

async function workspace(name: string) {
  const team = workspaceId.parse(`T_PAGES_${name}`);
  const org = orgId.parse(`pages-${name}`);
  if (env.DB) {
    await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0)").bind(org).run();
    const key = await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY);
    await new D1SlackInstallations(env.DB, key).link(
      {
        teamId: team,
        orgId: org,
        botUserId: memberId.parse("U_CARL"),
        installerUserId: ada,
        botToken: `xoxb-${name}`,
      },
      0,
    );
  }
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  const caller = (member: MemberId) => ({
    workspaceId: team,
    memberId: member,
    orgId: hosted ? org : undefined,
  });
  const actor = (member: MemberId, channelId = "CPUBLIC") => ({ ...caller(member), channelId });
  const publish = async (draft: Partial<PageDraft> = {}, member = ben, channelId?: string) => {
    const full = { title: "Plan", html: "<h1>First</h1>", files: [], private: false, ...draft };
    const result = await agent.publishPage(actor(member, channelId), full);
    const [, id = "", link = ""] = /^Page (\w+), version \d+: (\S+)/.exec(result.text) ?? [];
    return { ...result, id, link };
  };
  /** Asks, as the tool does, then runs what the member approved. */
  const approve = async (
    action: "share_public" | "share_workspace" | "delete",
    id: string,
    channelId?: string,
  ) => {
    const asked = await agent.changePage(actor(ben, channelId), { action, id }, false);
    if (asked.kind !== "ask") throw new Error(asked.text);
    const version = z.number().optional().parse(asked.args.version);
    const run = () => agent.changePage(actor(ben, channelId), { action, id, version }, true);
    return { args: asked.args, run };
  };
  /** The page as one member opens it. */
  const openAs = async (member: MemberId, id: string) => {
    const link = await agent.pageTicket(caller(member), id, "slack");
    return link === undefined ? undefined : (await get(link)).text();
  };
  const allowPublic = () => agent.operatePage(caller(ada), { kind: "public", enabled: true });
  return { team, agent, caller, actor, publish, approve, openAs, allowPublic };
}

function get(url: string, init?: RequestInit) {
  selfHosted = new URL(url).pathname.split("/")[2] ?? "";
  return Promise.resolve(worker.fetch(new Request(url, init), env, createExecutionContext()));
}

/** Nobody signed in, or not someone who may open it. */
async function expectClosed(link: string) {
  const response = await get(link);
  const { pathname } = new URL(link);
  if (hosted) {
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("location") ?? "");
    const [, , team, page] = pathname.split("/");
    expect(target.origin + target.pathname).toBe("https://carl.example.test/open-page");
    expect(Object.fromEntries(target.searchParams)).toEqual({ team, page });
  } else {
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("This page isn't public");
  }
}

it("serves a page to members only, with headers that leave it no scripts, network or origin", async () => {
  const w = await workspace("MEMBERS");
  const log = vi.spyOn(console, "log");
  const html = `<h1>Secret-Page-Text</h1><img src="chart.png">`;
  const files = [{ filename: "chart.png", bytes: png }];
  const page = await w.publish({ title: "Plan <b>", html, files });
  expect(page).toMatchObject({ published: true, used: ["chart.png"] });
  expect(page.link).toMatch(new RegExp(`^${origin}/p/${w.team}/[a-z2-7]{32}$`));

  await expectClosed(page.link);
  await expectClosed(`${page.link}?t=${"a".repeat(32)}`);
  await expectClosed(`${page.link}?latest`);
  // An unknown link gets the same answer, so it says nothing about what exists.
  await expectClosed(`${origin}/p/${w.team}/${"a".repeat(32)}`);

  const link = await w.agent.pageTicket(w.caller(cleo), page.id, "slack");
  const response = await get(link ?? "");
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("Secret-Page-Text");
  expect(text).toContain("<title>Plan &lt;b&gt;</title>");
  expect(text).toContain('src="data:image/png;base64,iVBORw0KGgo');
  expect(text).not.toContain("made this page with Carl");
  expect(Object.fromEntries(response.headers)).toEqual({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox allow-popups allow-popups-to-escape-sandbox",
    "cache-control": "private, no-store",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), geolocation=(), microphone=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-dns-prefetch-control": "off",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex, nofollow, noarchive",
  });
  // Guests aren't full members, and a link for one member ends.
  await expect(w.agent.pageTicket(w.caller(guest), page.id, "slack")).resolves.toBeUndefined();
  await runInDurableObject(w.agent, (_agent, { storage }) => {
    storage.sql.exec("UPDATE page_tickets SET expires_at = 1");
  });
  await expectClosed(link ?? "");
  const printed = JSON.stringify(log.mock.calls);
  for (const secret of ["Secret-Page-Text", page.link, link ?? ""])
    expect(printed).not.toContain(secret);
  log.mockRestore();
});

it("serves pages on their own address only, and nothing else there", async () => {
  const w = await workspace("HOST");
  const { link } = await w.publish();
  const { pathname } = new URL(link);
  expect((await get(`https://carl.example.test${pathname}`)).status).toBe(404);
  for (const path of ["/", "/setup", "/slack/events", "/mcp/callback", "/v1/models", "/p/x/y"])
    expect((await get(`${origin}${path}`)).status).toBe(404);
  for (const path of ["/slack/events", "/slack/interactivity", "/v1/tasks", pathname])
    expect((await get(`${origin}${path}`, { method: "POST" })).status).toBe(404);
  expect((await get(`${origin}/`)).headers.get("set-cookie")).toBeNull();
});

it("keeps workspaces apart", async () => {
  const a = await workspace("A");
  const b = await workspace("B");
  const page = await a.publish();
  const slug = page.link.split("/").at(-1) ?? "";
  await expectClosed(`${origin}/p/${b.team}/${slug}`);
  for (const target of [page.id, slug])
    await expect(b.agent.pageTicket(b.caller(ben), target, "slack")).resolves.toBeUndefined();
  await expect(b.agent.readPage(b.actor(ben), page.id, 0)).resolves.toContain("no page with that");
  await expect(b.agent.operatePage(b.caller(ada), { kind: "delete", id: page.id })).resolves.toBe(
    "missing",
  );
  // One workspace's ticket opens nothing in another.
  const other = await b.publish();
  const ticket = new URL((await a.agent.pageTicket(a.caller(ben), page.id, "slack")) ?? "").search;
  await expectClosed(`${other.link}${ticket}`);
  // Nor another page in its own workspace.
  const second = await a.publish();
  await expectClosed(`${second.link}${ticket}`);
  // Nor does one workspace's object answer for another.
  await runInDurableObject(b.agent, (agent) => {
    expect(() => agent.readPage(a.actor(ben), undefined, 0)).toThrow("does not match");
  });
});

it("opens a page to anyone only after approval of exactly that version", async () => {
  const w = await workspace("PUBLIC");
  await w.allowPublic();
  const page = await w.publish();
  const { args, run } = await w.approve("share_public", page.id);
  expect(Object.keys(args)[0]).toBe("warning");
  expect(args).toMatchObject({ version: 1, title: "Plan" });
  expect(args.warning).toContain("makes the page public");
  await expectClosed(page.link);

  // The page changed while the request waited.
  await w.publish({ id: page.id, html: "<h1>Second</h1>" });
  await expect(run()).resolves.toMatchObject({ kind: "refused" });
  await expectClosed(page.link);

  await expect((await w.approve("share_public", page.id)).run()).resolves.toMatchObject({
    kind: "done",
    text: expect.stringContaining("Anyone with the link sees version 2.") as string,
  });
  const visitor = await get(page.link);
  expect(visitor.status).toBe(200);
  const text = await visitor.text();
  expect(text).toContain("Second");
  expect(text).toContain("made this page with Carl");

  // Visitors keep the approved version; members see the newest.
  await w.publish({ id: page.id, html: "<h1>Third</h1>" });
  expect(await (await get(page.link)).text()).toContain("Second");
  expect(await w.openAs(cleo, page.id)).toContain("Third");

  // Only the owner can ask, and stopping needs no approval.
  const stop = { action: "stop_public" as const, id: page.id };
  await expect(w.agent.changePage(w.actor(cleo), stop, true)).resolves.toMatchObject({
    kind: "refused",
  });
  await expect(w.agent.changePage(w.actor(ben), stop, false)).resolves.toMatchObject({
    kind: "done",
  });
  await expectClosed(page.link);
});

it("keeps public links off until an admin turns them on", async () => {
  const w = await workspace("DEFAULT");
  const page = await w.publish();
  await expect(w.approve("share_public", page.id)).rejects.toThrow("Public page links are off");
  const on = { kind: "public" as const, enabled: true };
  await expect(w.agent.operatePage(w.caller(ben), on)).resolves.toBe("forbidden");
  await expect(w.agent.operatePage(w.caller(ada), on)).resolves.toBe("saved");
  await expectClosed(page.link);
  await (await w.approve("share_public", page.id)).run();
  expect((await get(page.link)).status).toBe(200);
});

it("lets admins turn public links off for the whole workspace", async () => {
  const w = await workspace("OFF");
  await w.allowPublic();
  const page = await w.publish();
  const { run } = await w.approve("share_public", page.id);
  await run();
  const off = { kind: "public" as const, enabled: false };
  await expect(w.agent.operatePage(w.caller(ben), off)).resolves.toBe("forbidden");
  expect((await get(page.link)).status).toBe(200);
  await expect(w.agent.operatePage(w.caller(ada), off)).resolves.toBe("saved");
  await expectClosed(page.link);
  // Neither an approval given before nor a new request works, and turning it on shares nothing.
  await expect(run()).resolves.toMatchObject({ kind: "refused" });
  await expect(w.approve("share_public", page.id)).rejects.toThrow("Public page links are off");
  await w.agent.operatePage(w.caller(ada), { ...off, enabled: true });
  await expectClosed(page.link);
  await runInDurableObject(w.agent, (_agent, { storage }) => {
    const details = JSON.stringify(storage.sql.exec("SELECT * FROM audit_events").toArray());
    for (const action of ["published", "shared_public", "public_pages"])
      expect(details).toContain(action);
    expect(details).not.toContain("Plan");
    expect(details).not.toContain(page.link.split("/").at(-1));
  });
});

it("keeps what came from a private conversation with its owner until they share it", async () => {
  const w = await workspace("PRIVATE");
  const dm = await w.publish({ html: "<p>From a DM</p>" }, ben, "D_BEN");
  const channel = await w.publish({}, ben, "CPRIVATE");
  const unknown = await w.publish({}, ben, "CUNKNOWN");
  const connection = await w.publish({ private: true });
  for (const { id } of [dm, channel, unknown, connection]) {
    expect(await w.openAs(cleo, id)).toBeUndefined();
    expect(await w.openAs(ben, id)).toBeDefined();
  }
  // An admin sees that it exists, but not what it is or what it says.
  const { pages } = await w.agent.pagesOverview(w.caller(ada));
  expect(pages).toHaveLength(4);
  expect(pages.map(({ title }) => title)).toEqual([null, null, null, null]);
  expect(await w.openAs(ada, dm.id)).toBeUndefined();

  // Its content doesn't come back in another conversation.
  const read = (id: string, place: string) => w.agent.readPage(w.actor(ben, place), id, 0);
  expect(await read(dm.id, "CPUBLIC")).toContain("direct message");
  expect(await read(channel.id, "CPRIVATE")).toContain("First");
  expect(await read(channel.id, "CPUBLIC")).not.toContain("First");
  expect(await read(dm.id, "D_BEN")).toContain("From a DM");

  // An update from a public channel doesn't open what was private.
  const { args, run } = await w.approve("share_workspace", dm.id, "D_BEN");
  expect(args.warning).toContain("private conversation or connection");
  expect(await w.openAs(cleo, dm.id)).toBeUndefined();
  await run();
  expect(await w.openAs(cleo, dm.id)).toContain("From a DM");
  await w.publish({ id: dm.id, html: "<p>New secret</p>" }, ben, "D_BEN");
  expect(await w.openAs(cleo, dm.id)).toContain("From a DM");
  expect(await w.openAs(ben, dm.id)).toContain("New secret");

  // The same for a public page that gets private content later.
  const open = await w.publish();
  await w.publish({ id: open.id, html: "<p>Salaries</p>", private: true });
  expect(await w.openAs(cleo, open.id)).toContain("First");
});

it("updates a page at the same link and goes back to an earlier version", async () => {
  const w = await workspace("VERSIONS");
  const files = [{ filename: "a.png", bytes: png }];
  const first = await w.publish({ html: `<h1>V1</h1><img src="a.png">`, files });
  for (const number of [2, 3, 4, 5, 6]) {
    const next = await w.publish({ id: first.id, html: `<h1>V${String(number)}</h1>` });
    expect(next.link).toBe(first.link);
  }
  expect(await w.openAs(cleo, first.id)).toContain("V6");
  await expect(w.agent.readPage(w.actor(ben), first.id, 0)).resolves.toContain("kept: 2, 3, 4, 5");
  const restore = (version: number, member = ben) =>
    w.agent.changePage(w.actor(member), { action: "restore", id: first.id, version }, false);
  await expect(restore(1)).resolves.toMatchObject({ kind: "refused" });
  await expect(restore(3, cleo)).resolves.toMatchObject({ kind: "refused" });
  await expect(restore(3)).resolves.toMatchObject({ kind: "done" });
  expect(await w.openAs(cleo, first.id)).toContain("V3");

  // An update can reuse an image of the version before it.
  const image = await w.publish({ html: `<img src="a.png">`, files });
  await w.publish({ id: image.id, html: `<h1>New</h1><img src="a.png">` });
  expect(await w.openAs(ben, image.id)).toContain("data:image/png;base64");
  // Only its owner can change it.
  await expect(w.publish({ id: first.id }, cleo)).resolves.toMatchObject({ published: false });
});

it("limits what one page, member and workspace can hold", async () => {
  const w = await workspace("LIMITS");
  const refusal = async (change: Partial<PageDraft>, member?: MemberId) => {
    const { published, text } = await w.publish(change, member);
    expect(published).toBe(false);
    return text;
  };
  expect(await refusal({ html: "x".repeat(pageLimits.htmlBytes + 1) })).toContain("256 KiB");
  expect(await refusal({ html: "<script>1</script>" })).toContain("<script>");
  expect(await refusal({ html: `<img src="a.png">` })).toContain("no image file named a.png");
  const bytes = new Uint8Array(pageLimits.totalBytes);
  bytes.set(png);
  const big = { html: `<img src="a.png">`, files: [{ filename: "a.png", bytes }] };
  expect(await refusal(big)).toContain("1.5 MiB");

  await Promise.all(Array.from({ length: pageLimits.perMember }, () => w.publish()));
  expect(await refusal({})).toContain("You already have 20 pages");
  await runInDurableObject(w.agent, (_agent, { storage }) => {
    const missing = pageLimits.perWorkspace - pageLimits.perMember;
    for (let index = 0; index < missing; index++) {
      const id = `aaaa${"abcdefghij"[Math.floor(index / 10)] ?? ""}${"abcdefghij"[index % 10] ?? ""}`;
      storage.sql.exec(
        `INSERT INTO pages SELECT ?, ?, org_id, 'U_OTHER', NULL, NULL, NULL, created_at, updated_at
          FROM pages LIMIT 1`,
        id,
        id.padEnd(32, "a"),
      );
      storage.sql.exec("INSERT INTO page_versions VALUES (?, 1, 'x', 'x')", id);
    }
  });
  expect(await refusal({}, cleo)).toContain("already has 100 pages");
});

it("deletes a page with all its versions, by approval, by an admin and by age", async () => {
  const w = await workspace("DELETE");
  await w.allowPublic();
  const files = [{ filename: "a.png", bytes: png }];
  const make = () => w.publish({ html: `<img src="a.png">`, files });
  const rows = () =>
    runInDurableObject(w.agent, (_agent, { storage }) =>
      ["pages", "page_versions", "page_images", "page_tickets"].map(
        (table) => storage.sql.exec(`SELECT * FROM ${table}`).toArray().length,
      ),
    );
  const mine = await make();
  const { run } = await w.approve("delete", mine.id);
  expect(await rows()).toEqual([1, 1, 1, 0]);
  await run();
  await expectClosed(mine.link);
  expect(await rows()).toEqual([0, 0, 0, 0]);

  const removed = await make();
  await w.openAs(ben, removed.id);
  await expect(
    w.agent.operatePage(w.caller(cleo), { kind: "delete", id: removed.id }),
  ).resolves.toBe("missing");
  await expect(
    w.agent.operatePage(w.caller(ada), { kind: "delete", id: removed.id }),
  ).resolves.toBe("deleted");
  expect(await rows()).toEqual([0, 0, 0, 0]);

  const old = await make();
  await (await w.approve("share_public", old.id)).run();
  await runInDurableObject(w.agent, (_agent, { storage }) => {
    const age = (pageLimits.days + 1) * 86_400_000;
    storage.sql.exec("UPDATE pages SET updated_at = updated_at - ?", age);
  });
  await expectClosed(old.link);
  await make();
  expect(await rows()).toEqual([1, 1, 1, 0]);
});

it("deletes the pages of a workspace that removed Carl", async () => {
  const w = await workspace("REMOVED");
  await w.allowPublic();
  const page = await w.publish();
  await (await w.approve("share_public", page.id)).run();
  const org = hosted ? w.caller(ben).orgId : undefined;
  if (env.DB)
    await env.DB.prepare("DELETE FROM slack_installations WHERE team_id = ?").bind(w.team).run();
  await w.agent.clearKnowledge(w.team, Date.now() + 1_000, org);
  await runInDurableObject(w.agent, (_agent, { storage }) => {
    for (const table of ["pages", "page_versions"])
      expect(storage.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
  });
  const response = await get(page.link);
  expect([403, 404]).toContain(response.status);
});

it("answers page commands to the member alone", async () => {
  const w = await workspace("COMMANDS");
  const { id, link } = await w.publish({ title: "Plan *now* <!channel>" });
  const send = (text: string, userId = ben) => {
    const message = {
      workspaceId: w.team,
      channelId: "D1",
      threadTs: "1.1",
      messageTs: "1.1",
      eventId: "Ev1",
      userId,
      text,
      trigger: "direct" as const,
    };
    return pageCommand(message, w.caller(userId).orgId, () => Promise.resolve(w.agent));
  };
  await expect(send("make me a page about cats")).resolves.toBeUndefined();
  const listed = await send("pages");
  expect(listed?.private).toBe(true);
  expect(listed?.texts.join()).toContain(link);
  expect(listed?.texts.join()).not.toContain("<!channel>");
  expect((await send("pages", cleo))?.texts.join()).toContain("You have no pages");
  expect((await send("pages", ada))?.texts.join()).toContain("Pages in this workspace");

  const opened = (await send(`page open ${id}`, cleo))?.texts.join() ?? "";
  const url = /https:\S+/.exec(opened)?.[0] ?? "";
  expect((await get(url)).status).toBe(200);
  expect((await send("pages public off"))?.texts).toEqual([
    "Only a Slack workspace admin or owner can change that.",
  ]);
  expect((await send("pages public off", ada))?.texts).toEqual(["Saved."]);
  await send(`page private ${id}`);
  expect(await w.openAs(cleo, id)).toBeUndefined();
  expect((await send(`page delete ${id}`, cleo))?.texts.join()).toContain("no page with that ID");
  expect((await send(`page delete ${id}`))?.texts.join()).toContain("Page deleted");
  await expectClosed(link);
});

it.runIf(hosted)("gives the dashboard pages, changes and links for its own members", async () => {
  const w = await workspace("DASHBOARD");
  const context = createExecutionContext();
  const api = new ConnectionsApi(context, env);
  const caller = (member: MemberId) => ({
    ...w.caller(member),
    orgId: orgId.parse("pages-DASHBOARD"),
  });
  const page = await w.publish();
  const slug = page.link.split("/").at(-1) ?? "";
  await expect(api.pages(caller(ben))).resolves.toMatchObject({
    role: "member",
    overview: { publicLinks: false, pages: [{ id: page.id, own: true }] },
  });
  await expect(api.pages(caller(cleo))).resolves.toMatchObject({ overview: { pages: [] } });
  await expect(api.pages(caller(ada))).resolves.toMatchObject({
    role: "admin",
    overview: { pages: [{ id: page.id, own: false }] },
  });
  await expect(api.pages({ ...caller(ada), orgId: orgId.parse("someone-else") })).resolves.toEqual({
    role: "ineligible",
  });

  const open = (member: MemberId, team = w.team) =>
    api.openPage({ workspaceId: team, memberId: member, page: slug });
  const link = await open(cleo);
  expect((await get(link ?? "")).status).toBe(200);
  await expect(open(guest)).resolves.toBeUndefined();
  await expect(open(cleo, workspaceId.parse("T_NOT_HERE"))).resolves.toBeUndefined();
  await expect(
    api.changePages({ ...caller(ada), change: { kind: "delete", id: page.id } }),
  ).resolves.toEqual({ notice: "Page deleted. Its link stopped working." });
  await expect(open(ben)).resolves.toBeUndefined();
  await waitOnExecutionContext(context);
});
