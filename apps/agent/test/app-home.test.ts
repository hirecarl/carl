import { memberId, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { signSlackRequest } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { generateText } from "ai";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { limitAmountHelp } from "../src/limit-amount.js";
import { wireThread } from "../src/wiring/thread.js";

const root = "https://carl.example.test";
const signingSecret = "fixture-signing-secret";
const admin = memberId.parse("U_ADMIN");
const member = memberId.parse("U_MEMBER");
const alice = memberId.parse("U_ALICE");
const storedKey = `sk-ant-${"k".repeat(40)}`;
const network = setupNetwork();
const requests: { method: string; body: URLSearchParams }[] = [];
let teams = 0;

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

beforeEach(() => {
  requests.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      // Carl's own identity lookup is not part of what these tests count.
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = new URLSearchParams(await request.text());
      requests.push({ method, body });
      if (method === "users.info") {
        const id = body.get("user");
        return HttpResponse.json({ ok: true, user: { id, is_admin: id === admin } });
      }
      if (["views.publish", "views.open"].includes(method)) return HttpResponse.json({ ok: true });
      throw new Error("Unexpected Slack API method");
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

function newTeam(): WorkspaceId {
  teams++;
  return workspaceId.parse(`T_HOME${String(teams)}`);
}

async function post(path: string, body: string, contentType: string, secret = signingSecret) {
  const headers = await signSlackRequest(body, secret, Math.floor(Date.now() / 1_000));
  headers.set("content-type", contentType);
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request(root + path, { method: "POST", body, headers }),
    env,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

function interact(payload: unknown, secret?: string) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  return post("/slack/interactivity", body, "application/x-www-form-urlencoded", secret);
}

function action(team: WorkspaceId, user: string, details: Record<string, unknown>) {
  return {
    type: "block_actions",
    team: { id: team, domain: "carl" },
    user: { id: user },
    trigger_id: "1337.42.trigger",
    actions: [details],
    // App Home buttons arrive with a view container, not a message container.
    container: { type: "view", view_id: "V_HOME" },
    view: { type: "home" },
  };
}

function submission(
  team: WorkspaceId,
  user: string,
  callbackId: string,
  values: Record<string, Record<string, unknown>>,
  metadata = "",
) {
  const state = Object.fromEntries(
    Object.entries(values).map(([id, value]) => [id, { [id]: value }]),
  );
  return {
    type: "view_submission",
    team: { id: team },
    user: { id: user },
    view: { callback_id: callbackId, private_metadata: metadata, state: { values: state } },
  };
}

const text = (value: string) => ({ type: "plain_text_input", value });
const methods = () => requests.map(({ method }) => method);
const workspace = (team: WorkspaceId) => getAgentByName(env.WORKSPACE_AGENT, team);

function publishedView() {
  const body = requests.findLast(({ method }) => method === "views.publish")?.body;
  return {
    user: body?.get("user_id"),
    view: JSON.stringify(JSON.parse(body?.get("view") ?? "{}")),
  };
}

async function saveFact(team: WorkspaceId) {
  const stub = await workspace(team);
  const saved = await stub.changeChannelMemory(
    { workspaceId: team, channelId: "C0FACTS" },
    { kind: "save", text: "Standup is at 9:30.", eventId: "Ev_fact" },
    { memberId: member, messageTs: "1.000001" },
  );
  if (saved.kind !== "saved") throw new Error("Expected a saved fact");
  return saved.id;
}

it("omits GitHub delivery status without a webhook secret", async () => {
  const team = newTeam();
  const state = await (await workspace(team)).homeState({ workspaceId: team, memberId: admin });
  expect(state.connections).not.toHaveProperty("githubDelivery");
});

it("requires a valid Slack signature", async () => {
  const response = await interact(action(newTeam(), admin, { action_id: "home:limit:open" }), "x");
  expect(response.status).toBe(401);
  expect(requests).toEqual([]);
});

it("opens the custom OAuth form for admins and returns only a sign-in link after saving", async () => {
  const team = newTeam();
  const open = { action_id: "home:connections:oauth-app" };
  await interact(action(team, member, open));
  expect(methods()).not.toContain("views.open");
  await interact(action(team, admin, open));
  const modal = requests.find(({ method }) => method === "views.open")?.body.get("view");
  expect(modal).toContain(`${root}/mcp/callback`);
  const values = {
    mcp_url: text("https://customer.example.test/mcp"),
    client_id: text("fixture-oauth-client"),
    client_secret: text("fixture-oauth-secret"),
    scopes: text("reports.read"),
    mcp_visibility: { type: "static_select", selected_option: { value: "private" } },
  };
  const send = (user: string) =>
    interact(submission(team, user, "home:connections:oauth-app:submit", values));
  expect(await (await send(member)).text()).toContain("Only workspace admins");
  const updated = await (await send(admin)).text();
  expect(updated).toContain("OAuth app saved");
  expect(updated).toContain(`${root}/mcp/connect/`);
  expect(updated).not.toContain("fixture-oauth-");
  expect(publishedView().view).toContain("customer");
});

it.each([
  ["malformed JSON", "payload=%7Bnot-json"],
  ["no payload field", "token=abc"],
  [
    "wrong field types",
    `payload=${encodeURIComponent(JSON.stringify({ ...action(newTeam(), admin, {}), team: { id: 7 } }))}`,
  ],
  [
    "no actions",
    `payload=${encodeURIComponent(JSON.stringify({ ...action(newTeam(), admin, {}), actions: [] }))}`,
  ],
  [
    "an unknown type",
    `payload=${encodeURIComponent(JSON.stringify({ type: "shortcut", team: { id: "T1" }, user: { id: "U1" } }))}`,
  ],
])("rejects %s with 400", async (_name, body) => {
  const response = await post("/slack/interactivity", body, "application/x-www-form-urlencoded");
  expect(response.status).toBe(400);
  expect(requests).toEqual([]);
});

it("acknowledges an unknown prefix without touching Slack", async () => {
  const response = await interact(action(newTeam(), admin, { action_id: "approval:allow" }));
  expect(response.status).toBe(200);
  expect(requests).toEqual([]);
});

it("refuses every admin action from a member without changing anything", async () => {
  const team = newTeam();
  const factId = await saveFact(team);
  const log = vi.spyOn(console, "log");
  const actions = [
    { action_id: "home:model:select", selected_option: { value: "anthropic:claude-haiku-5-5" } },
    { action_id: "home:key:open", value: "anthropic" },
    { action_id: "home:limit:open" },
    { action_id: "home:default-limit:open" },
    { action_id: "home:memory:delete", value: `C0FACTS:${String(factId)}` },
    { action_id: "home:instructions:open" },
  ];
  for (const details of actions) {
    const response = await interact(action(team, member, details));
    expect(response.status).toBe(200);
  }
  const submissions = [
    submission(team, member, "home:key:submit", { key: text(storedKey) }, "anthropic"),
    submission(team, member, "home:limit:submit", {
      member: { type: "users_select", selected_user: alice },
      amount: text("5"),
    }),
    submission(team, member, "home:default-limit:submit", { amount: text("none") }),
    submission(team, member, "home:instructions:submit", { instructions: text("Be rude.") }),
  ];
  for (const payload of submissions) {
    const response = await interact(payload);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ response_action: "errors" });
    expect(JSON.stringify(body)).toContain("Only workspace admins");
  }
  expect(methods()).not.toContain("views.open");
  const refused = log.mock.calls.filter(([line]) => String(line).includes("home.action.refused"));
  expect(refused).toHaveLength(actions.length + submissions.length);
  log.mockRestore();

  const stub = await workspace(team);
  expect(await stub.threadModel(team)).toMatchObject({ model: undefined, keys: {}, ownKey: false });
  const usage = await stub.usageSummary({
    workspaceId: team,
    memberId: admin,
    includeWorkspace: true,
  });
  expect(usage.workspace?.overrides).toEqual([]);
  expect(usage.workspace?.defaultLimit.setting).toEqual({ kind: "inherit" });
  expect(await stub.listChannelMemory({ workspaceId: team, channelId: "C0FACTS" })).toHaveLength(1);
  expect(await stub.workspaceInstructions(team)).toBeUndefined();
  // Members get their read-only Home back after a refused button.
  expect(publishedView().view).not.toContain("home:");
});

it("stores the admin's model choice for the next thread", async () => {
  const team = newTeam();
  const value = "anthropic:claude-haiku-5-5";
  const response = await interact(
    action(team, admin, { action_id: "home:model:select", selected_option: { value } }),
  );
  expect(response.status).toBe(200);
  expect((await wireThread(env, team)).model).toEqual({
    provider: "anthropic",
    id: "claude-haiku-5-5",
  });
  const { user, view } = publishedView();
  expect(user).toBe(admin);
  expect(view).toContain(
    '"initial_option":{"text":{"type":"plain_text","text":"Claude Haiku 5.5 · Anthropic"}',
  );
  expect(view).toContain("Chosen by a workspace admin");

  // A model outside the priced list is ignored.
  await interact(
    action(team, admin, {
      action_id: "home:model:select",
      selected_option: { value: "anthropic:unknown" },
    }),
  );
  expect((await wireThread(env, team)).model.id).toBe("claude-haiku-5-5");
});

it("saves workspace instructions from App Home and adds them to every thread's task", async () => {
  const team = newTeam();
  const open = await interact(action(team, admin, { action_id: "home:instructions:open" }));
  expect(open.status).toBe(200);
  const opened = requests.findLast(({ method }) => method === "views.open")?.body.get("view");
  expect(opened).toContain("home:instructions:submit");
  expect(opened).not.toContain("initial_value");

  const saved = await interact(
    submission(team, admin, "home:instructions:submit", {
      instructions: text("  Reply in British English.\nNo emojis.  "),
    }),
  );
  expect(saved.status).toBe(200);
  expect((await wireThread(env, team)).deps.workspaceInstructions).toBe(
    "Reply in British English.\nNo emojis.",
  );
  expect(publishedView().view).toContain(">Reply in British English.\\n>No emojis.");

  // The editor opens with the saved text, and too much text is refused in the modal.
  await interact(action(team, admin, { action_id: "home:instructions:open" }));
  expect(requests.findLast(({ method }) => method === "views.open")?.body.get("view")).toContain(
    '"initial_value":"Reply in British English.\\nNo emojis."',
  );
  const tooLong = await interact(
    submission(team, admin, "home:instructions:submit", { instructions: text("a".repeat(3_001)) }),
  );
  expect(await tooLong.json()).toMatchObject({
    response_action: "errors",
    errors: { instructions: "Keep the instructions to 3000 characters or fewer." },
  });

  // An empty box removes them.
  await interact(submission(team, admin, "home:instructions:submit", { instructions: text("") }));
  expect((await wireThread(env, team)).deps.workspaceInstructions).toBeUndefined();
  expect(await (await workspace(team)).workspaceInstructions(team)).toBeUndefined();
});

it("saves a model key without exposing it and uses it before the environment key", async () => {
  const team = newTeam();
  const checks: { url: string; key: string | null }[] = [];
  network.use(
    http.get("https://api.anthropic.com/v1/models", ({ request }) => {
      checks.push({ url: request.url, key: request.headers.get("x-api-key") });
      return HttpResponse.json({ data: [] });
    }),
  );
  const log = vi.spyOn(console, "log");
  const open = await interact(
    action(team, admin, { action_id: "home:key:open", value: "anthropic" }),
  );
  expect(open.status).toBe(200);
  const modal = requests.find(({ method }) => method === "views.open")?.body;
  expect(modal?.get("trigger_id")).toBe("1337.42.trigger");
  expect(JSON.parse(modal?.get("view") ?? "{}")).toMatchObject({
    callback_id: "home:key:submit",
    private_metadata: "anthropic",
  });

  const wrong = await interact(
    submission(
      team,
      admin,
      "home:key:submit",
      { key: text(`sk-or-${"k".repeat(40)}`) },
      "anthropic",
    ),
  );
  expect(await wrong.json()).toEqual({
    response_action: "errors",
    errors: { key: "That doesn't look like a key for this provider." },
  });
  const spaced = await interact(
    submission(
      team,
      admin,
      "home:key:submit",
      { key: text(`sk-ant-${"k".repeat(20)} x`) },
      "anthropic",
    ),
  );
  expect(await spaced.json()).toEqual({
    response_action: "errors",
    errors: { key: "Remove spaces from the key." },
  });

  const saved = await interact(
    submission(team, admin, "home:key:submit", { key: text(`  ${storedKey}  `) }, "anthropic"),
  );
  expect(saved.status).toBe(200);
  expect(await saved.text()).toBe("");
  const { view } = publishedView();
  expect(view).toContain("*Anthropic:* saved");
  expect(view).toContain("Replace key");
  expect(view).toContain("Remove key");
  // The key was checked with a free call before it was saved, and only in a header.
  expect(checks).toHaveLength(1);
  expect(checks[0]?.url).toBe("https://api.anthropic.com/v1/models?limit=1");

  for (const { body } of requests) expect(body.toString()).not.toContain("kkkkkkkkkk");
  for (const [line] of log.mock.calls) expect(String(line)).not.toContain(storedKey);
  log.mockRestore();
  const state = await (await workspace(team)).homeState({ workspaceId: team, memberId: admin });
  expect(JSON.stringify(state)).not.toContain(storedKey);

  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      type: "message",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 3 },
    }),
  );
  const { deps, model } = await wireThread(env, team, { modelFetch: fetcher });
  const resolved = await deps.models.resolve(team, model);
  await generateText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  const [, init] = fetcher.mock.calls[0] ?? [];
  expect(new Headers(init?.headers).get("x-api-key")).toBe(storedKey);
  expect(checks[0]?.key).toBe(storedKey);

  // Removing the key goes back to the environment's key.
  const removed = await interact(
    action(team, admin, { action_id: "home:key:remove", value: "anthropic" }),
  );
  expect(removed.status).toBe(200);
  expect((await (await workspace(team)).threadModel(team)).keys).toEqual({});
  expect(publishedView().view).toContain("*Anthropic:* from environment");
});

it("says right away when a provider refuses a key, and saves nothing", async () => {
  const team = newTeam();
  network.use(
    http.get("https://api.openai.com/v1/models", () =>
      HttpResponse.json({ error: { code: "invalid_api_key" } }, { status: 401 }),
    ),
  );
  const refused = await interact(
    submission(team, admin, "home:key:submit", { key: text(`sk-${"t".repeat(40)}`) }, "openai"),
  );
  expect(await refused.json()).toEqual({
    response_action: "errors",
    errors: { key: "That key didn't work. Check it in the OpenAI platform and paste it again." },
  });
  expect(await (await workspace(team)).threadModel(team)).toMatchObject({
    model: undefined,
    keys: {},
    ownKey: false,
  });
});

it("sets member and default limits from modals and rejects invalid amounts", async () => {
  const team = newTeam();
  for (const id of ["home:limit:open", "home:default-limit:open"]) {
    expect((await interact(action(team, admin, { action_id: id }))).status).toBe(200);
  }
  expect(methods().filter((method) => method === "views.open")).toHaveLength(2);

  const invalid = await interact(
    submission(team, admin, "home:limit:submit", {
      member: { type: "users_select", selected_user: alice },
      amount: text("12.345"),
    }),
  );
  expect(await invalid.json()).toEqual({
    response_action: "errors",
    errors: { amount: limitAmountHelp },
  });
  const noMember = await interact(
    submission(team, admin, "home:limit:submit", {
      member: { type: "users_select", selected_user: null },
      amount: text("5"),
    }),
  );
  expect(await noMember.json()).toEqual({
    response_action: "errors",
    errors: { member: "Choose a member." },
  });

  const limit = await interact(
    submission(team, admin, "home:limit:submit", {
      member: { type: "users_select", selected_user: alice },
      amount: text("$12.50"),
    }),
  );
  expect(await limit.text()).toBe("");
  const fallback = await interact(
    submission(team, admin, "home:default-limit:submit", { amount: text("none") }),
  );
  expect(await fallback.text()).toBe("");

  const usage = await (
    await workspace(team)
  ).usageSummary({
    workspaceId: team,
    memberId: admin,
    includeWorkspace: true,
  });
  expect(usage.workspace?.overrides).toMatchObject([
    { memberId: alice, limit: 12_500_000, setBy: admin },
  ]);
  expect(usage.workspace?.defaultLimit.setting).toEqual({ kind: "none" });
  expect(publishedView().view).toContain("<@U_ALICE> $12.50");
});

it("lets an admin delete any member's saved fact", async () => {
  const team = newTeam();
  const id = await saveFact(team);
  const response = await interact(
    action(team, admin, { action_id: "home:memory:delete", value: `C0FACTS:${String(id)}` }),
  );
  expect(response.status).toBe(200);
  expect(
    await (await workspace(team)).listChannelMemory({ workspaceId: team, channelId: "C0FACTS" }),
  ).toEqual([]);
  expect(publishedView().view).toContain("No saved channel facts yet.");

  const malformed = await interact(
    action(team, admin, { action_id: "home:memory:delete", value: "C0FACTS:<script>" }),
  );
  expect(malformed.status).toBe(400);
});

it.each([
  [admin, true],
  [member, false],
])("publishes the composed Home when %s opens it", async (user, isAdmin) => {
  const team = newTeam();
  await saveFact(team);
  const payload = {
    type: "event_callback",
    team_id: team,
    event_id: `Ev_home_${user}`,
    event: { type: "app_home_opened", tab: "home", user },
  };
  const response = await post("/slack/events", JSON.stringify(payload), "application/json");
  expect(response.status).toBe(200);
  // One lookup keeps guests out and one says whether this is an admin. The auth.test lookup behind
  // the admin's channel picker is answered but not counted.
  expect(methods()).toEqual(["users.info", "users.info", "views.publish"]);
  const { user: published, view } = publishedView();
  expect(published).toBe(user);
  for (const heading of [
    "Hey, I’m Carl",
    "Model",
    "Model keys",
    "Connections",
    "Spend",
    "Channel memory",
  ]) {
    expect(view).toContain(`"text":"${heading}"`);
  }
  expect(view).toContain("Standup is at 9:30.");
  expect(view).toContain("*Anthropic:* from environment");
  expect(view.includes("static_select")).toBe(isAdmin);
  expect(view.includes("Workspace this month")).toBe(isAdmin);
  expect(view.includes('"type":"button"')).toBe(isAdmin);
});

it("lets an admin choose who may use Carl and shows others a Home without settings", async () => {
  const team = newTeam();
  await saveFact(team);
  await interact(action(team, admin, { action_id: "home:access:open" }));
  expect(methods()).toContain("views.open");
  await interact(
    submission(team, admin, "home:access:submit", {
      access: { type: "radio_buttons", selected_option: { value: "chosen" } },
      chosen_members: { type: "multi_users_select", selected_users: [alice] },
    }),
  );
  const stub = await workspace(team);
  await expect(stub.chosenMembers(team)).resolves.toEqual([alice]);
  expect(publishedView().view).toContain("Admins and <@U_ALICE>");

  const open = (user: string) =>
    post(
      "/slack/events",
      JSON.stringify({
        type: "event_callback",
        team_id: team,
        event_id: `Ev_home_${user}`,
        event: { type: "app_home_opened", user, tab: "home" },
      }),
      "application/json",
    );
  await open(member);
  expect(publishedView().view).toContain("You can't use Carl");
  expect(publishedView().view).not.toContain("Standup is at 9:30");
  await expect(stub.mayUseCarl(team, member)).resolves.toBe(false);
  await expect(stub.mayUseCarl(team, alice)).resolves.toBe(true);

  await interact(
    submission(team, admin, "home:access:submit", {
      access: { type: "radio_buttons", selected_option: { value: "everyone" } },
      chosen_members: { type: "multi_users_select", selected_users: [alice] },
    }),
  );
  await expect(stub.chosenMembers(team)).resolves.toBeNull();
  await expect(stub.mayUseCarl(team, member)).resolves.toBe(true);
});

async function savedSchedule(team: WorkspaceId, creator: typeof member, prompt: string) {
  const result = await (
    await workspace(team)
  ).createSchedule({
    workspaceId: team,
    memberId: creator,
    channelId: "C0REPORTS",
    tz: "Europe/London",
    rule: { kind: "weekly", days: [1], time: "09:00" },
    prompt,
    connectionIds: [],
    model: null,
  });
  if (result.kind !== "saved") throw new Error(`Schedule setup failed: ${result.kind}`);
  return result.schedule.id;
}

const press = (team: WorkspaceId, user: string, actionId: string, value: string) =>
  interact(action(team, user, { action_id: actionId, value }));

async function statusOf(team: WorkspaceId, viewer: typeof member, id: string) {
  const list = await (
    await workspace(team)
  ).listWorkspaceSchedules({ workspaceId: team, memberId: viewer, isAdmin: true });
  return list.find((schedule) => schedule.id === id)?.status;
}

it("shows a member only their own schedules and lets only them pause and resume", async () => {
  const team = newTeam();
  const own = await savedSchedule(team, member, "Member digest");
  await savedSchedule(team, alice, "Alice private digest");

  await press(team, member, "myschedules:pause", own);
  expect(await statusOf(team, member, own)).toBe("paused");
  expect(publishedView().view).toContain("Member digest");
  expect(publishedView().view).toContain("Paused · ");
  expect(publishedView().view).not.toContain("Alice private digest");

  await press(team, member, "myschedules:resume", own);
  expect(await statusOf(team, member, own)).toBe("active");

  // Neither another member nor a Slack admin changes it from App Home.
  for (const other of [alice, admin]) {
    requests.length = 0;
    await press(team, other, "myschedules:pause", own);
    expect(await statusOf(team, member, own)).toBe("active");
    expect(requests.find(({ method }) => method === "views.open")?.body.get("view")).toContain(
      "Only the creator",
    );
  }
  expect(publishedView().view).not.toContain("Member digest");
});

it("refuses the schedule buttons from a member who can't use Carl", async () => {
  const team = newTeam();
  const own = await savedSchedule(team, member, "Member digest");
  await (
    await workspace(team)
  ).setChosenMembers({ workspaceId: team, setBy: admin, members: [alice] });
  await press(team, member, "myschedules:pause", own);
  expect(await statusOf(team, member, own)).toBe("active");
  expect(publishedView().view).not.toContain("Member digest");
});

const brandValues = (colors: string, font: string, tone: string) => ({
  brand_colors: text(colors),
  brand_font: text(font),
  brand_tone: text(tone),
});

it("lets a self-host admin set the brand kit's text, keeping a saved logo", async () => {
  const team = newTeam();
  const stub = await workspace(team);
  const png = new Uint8Array(32);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  png.set([0, 0, 0, 40, 0, 0, 0, 40], 16);
  await stub.setBrandKit({
    workspaceId: team,
    setBy: admin,
    text: { colors: "", font: "", tone: "" },
    logo: png,
  });
  await interact(action(team, admin, { action_id: "home:brand:open" }));
  expect(methods()).toContain("views.open");

  const refused = await interact(
    submission(team, admin, "home:brand:submit", brandValues("navy", "", "")),
  );
  await expect(refused.json()).resolves.toMatchObject({
    response_action: "errors",
    errors: { brand_colors: expect.stringContaining("hex") as unknown },
  });

  await interact(
    submission(team, admin, "home:brand:submit", brandValues("#112233", "Inter", "Be <warm>.")),
  );
  await expect(stub.brandKit(team)).resolves.toMatchObject({
    colors: ["#112233"],
    font: "Inter",
    tone: "Be <warm>.",
    logo: { type: "png" },
  });
  expect(publishedView().view).toContain("Tone: Be &lt;warm&gt;.");
  expect(publishedView().view).toContain("Logo: saved");
});

it("does not show or change the brand kit for a member", async () => {
  const team = newTeam();
  const stub = await workspace(team);
  await stub.setBrandKit({
    workspaceId: team,
    setBy: admin,
    text: { colors: "", font: "", tone: "Admin tone." },
  });
  await interact(action(team, member, { action_id: "home:brand:open" }));
  expect(methods()).not.toContain("views.open");
  await interact(submission(team, member, "home:brand:submit", brandValues("", "", "Forged")));
  await expect(
    stub.setBrandKit({
      workspaceId: team,
      setBy: member,
      text: { colors: "", font: "", tone: "Forged" },
    }),
  ).resolves.toEqual({ kind: "forbidden" });
  await expect(stub.brandKit(team)).resolves.toMatchObject({ tone: "Admin tone." });
  await expect(stub.homeState({ workspaceId: team, memberId: member })).resolves.not.toHaveProperty(
    "brand",
  );
});
