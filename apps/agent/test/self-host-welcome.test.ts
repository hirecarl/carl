import { memberId, workspaceId } from "@carl/core";
import { signSlackRequest } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index.js";

const admin = memberId.parse("U_ADMIN");
const owner = memberId.parse("U_OWNER");
const member = memberId.parse("U_MEMBER");
const network = setupNetwork();
const requests: { method: string; body: URLSearchParams }[] = [];
let sequence = 0;
let team = workspaceId.parse("T_WELCOME");
let teamName: string | undefined;

beforeAll(() => {
  network.enable();
});
afterAll(() => {
  network.disable();
});
afterEach(() => {
  vi.restoreAllMocks();
  network.resetHandlers();
});

beforeEach(() => {
  team = workspaceId.parse(`T_WELCOME_${String(++sequence)}`);
  teamName = "Design & <Friends>";
  requests.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      const body = new URLSearchParams(await request.text());
      requests.push({ method, body });
      switch (method) {
        case "auth.test":
          return HttpResponse.json({
            ok: true,
            team_id: team,
            user_id: "U_CARL",
            team: teamName,
            url: "https://welcome.slack.com/",
          });
        case "users.info": {
          const id = body.get("user");
          return HttpResponse.json({
            ok: true,
            user: { id, is_admin: id === admin, is_owner: id === owner },
          });
        }
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: "D_WELCOME" } });
        case "assistant.threads.setSuggestedPrompts":
        case "views.publish":
        case "chat.postMessage":
          return HttpResponse.json({ ok: true });
        default:
          throw new Error("Unexpected Slack API method");
      }
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

type Overrides = Partial<Env & { CARL_ADMIN_USER_ID: string; CARL_CHANNEL_LEARNING: boolean }>;

async function deliver(event: object, overrides: Overrides = {}) {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: team,
    event_id: crypto.randomUUID(),
    event_time: Math.floor(Date.now() / 1_000),
    event,
  });
  const headers = await signSlackRequest(
    body,
    env.SLACK_SIGNING_SECRET,
    Math.floor(Date.now() / 1_000),
  );
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://welcome.example.test/slack/events", { method: "POST", body, headers }),
    { ...env, SLACK_BOT_TOKEN: `fixture-welcome-${team}`, ...overrides },
    context,
  );
  expect(response.status).toBe(200);
  return context;
}

function open(user = admin, tab: "messages" | "home" = "messages", overrides?: Overrides) {
  return deliver({ type: "app_home_opened", tab, channel: "D_WELCOME", user }, overrides);
}

const calls = (name: string) => requests.filter(({ method }) => method === name);
const posts = () => calls("chat.postMessage").map(({ body }) => body);

function deferred<Value>() {
  let resolve: (value: Value) => void = () => {
    throw new Error("Deferred promise was not initialized");
  };
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("sends one welcome on the first eligible open and skips later welcome lookups", async () => {
  await waitOnExecutionContext(await open());
  expect(posts()).toHaveLength(1);
  expect(calls("conversations.open")[0]?.body.get("users")).toBe(admin);
  expect(posts()[0]?.get("text")).toContain(
    "Hi <@U_ADMIN>! Carl is set up in *Design &amp; &lt;Friends&gt;*.",
  );
  expect(posts()[0]?.get("text")).toContain("API key in my App Home");
  expect(posts()[0]?.get("text")).not.toMatch(/credits|dashboard|pull request/);
  expect(posts()[0]?.get("blocks")).toContain("onboarding:channels");
  expect(posts()[0]?.get("blocks")).toContain("onboarding:connect:linear");
  expect(calls("assistant.threads.setSuggestedPrompts")).toHaveLength(1);

  await waitOnExecutionContext(await open(owner));
  expect(posts()).toHaveLength(1);
  expect(calls("users.info")).toHaveLength(1);
  expect(calls("auth.test")).toHaveLength(1);
});

it("leaves the welcome available after a member opens Carl", async () => {
  await waitOnExecutionContext(await open(member));
  expect(posts()).toHaveLength(0);
  await waitOnExecutionContext(await open(owner));
  expect(posts()).toHaveLength(1);
  expect(calls("conversations.open")[0]?.body.get("users")).toBe(owner);
});

it("welcomes only the configured member when a different Slack admin opens Carl first", async () => {
  const overrides = { CARL_ADMIN_USER_ID: member };
  await waitOnExecutionContext(await open(admin, "messages", overrides));
  expect(calls("users.info")).toHaveLength(0);
  expect(posts()).toHaveLength(0);

  await waitOnExecutionContext(await open(member, "messages", overrides));
  expect(posts()).toHaveLength(1);
  expect(calls("conversations.open")[0]?.body.get("users")).toBe(member);
  // This member is not a Slack admin, so the setup buttons would refuse them.
  expect(posts()[0]?.get("blocks")).not.toContain("onboarding:");
  expect(posts()[0]?.get("text")).not.toContain("App Home");
});

it("retries when the DM could not be opened, because nothing was posted", async () => {
  network.use(
    http.post("https://slack.com/api/conversations.open", () => HttpResponse.error(), {
      once: true,
    }),
  );
  await waitOnExecutionContext(await open());
  expect(posts()).toHaveLength(0);
  await waitOnExecutionContext(await open());
  expect(posts()).toHaveLength(1);
});

it("claims the welcome only once for simultaneous opens", async () => {
  const contexts = await Promise.all([open(), open(owner)]);
  await Promise.all(contexts.map((context) => waitOnExecutionContext(context)));
  expect(calls("conversations.open")).toHaveLength(1);
  expect(posts()).toHaveLength(1);
});

it("publishes App Home while the welcome is pending and retries after Slack rejects it", async () => {
  const rejection = deferred<Response>();
  const send = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValue(HttpResponse.json({ ok: true }))
    .mockReturnValueOnce(rejection.promise);
  const publish = vi.fn(() => HttpResponse.json({ ok: true }));
  network.use(
    http.post("https://slack.com/api/chat.postMessage", send),
    http.post("https://slack.com/api/views.publish", publish),
  );

  const context = await open(admin, "home", { CARL_CHANNEL_LEARNING: false });
  try {
    await vi.waitFor(
      () => {
        expect(send).toHaveBeenCalledOnce();
        expect(publish).toHaveBeenCalledOnce();
      },
      { timeout: 10_000 },
    );
  } finally {
    rejection.resolve(HttpResponse.json({ ok: false, error: "channel_not_found" }));
  }
  await waitOnExecutionContext(context);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  await workspace.setWorkspaceInstructions({
    workspaceId: team,
    setBy: admin,
    text: "Keep replies short.",
  });
  await waitOnExecutionContext(await open());
  await waitOnExecutionContext(await open());
  expect(send).toHaveBeenCalledTimes(2);
}, 60_000);

it("keeps the claim after a post times out and Slack may still deliver it", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 30_000 ? 2_000 : ms));
  const delivery = deferred<Response>();
  const post = vi.fn(() => delivery.promise);
  network.use(http.post("https://slack.com/api/chat.postMessage", post));

  try {
    await waitOnExecutionContext(await open());
    expect(post).toHaveBeenCalledOnce();
    delivery.resolve(HttpResponse.json({ ok: true }));
    await waitOnExecutionContext(await open());
    expect(post).toHaveBeenCalledOnce();
    expect(calls("users.info")).toHaveLength(1);
  } finally {
    delivery.resolve(HttpResponse.json({ ok: true }));
  }
}, 60_000);

it("settles an upgraded workspace with saved settings before looking up admin status", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  await workspace.setWorkspaceInstructions({
    workspaceId: team,
    setBy: admin,
    text: "Keep replies short.",
  });
  await waitOnExecutionContext(await open());
  await workspace.setWorkspaceInstructions({ workspaceId: team, setBy: admin, text: "" });
  await waitOnExecutionContext(await open(owner));
  expect(calls("users.info")).toHaveLength(0);
  expect(calls("auth.test")).toHaveLength(0);
  expect(posts()).toHaveLength(0);
});

it("keeps the welcome settled after Slack uninstalls and reinstalls Carl", async () => {
  await waitOnExecutionContext(await open());
  await waitOnExecutionContext(await deliver({ type: "app_uninstalled" }));
  await waitOnExecutionContext(
    await open(owner, "messages", { SLACK_BOT_TOKEN: "fixture-new-token" }),
  );
  expect(posts()).toHaveLength(1);
  expect(calls("users.info")).toHaveLength(1);
});

it("uses a plain greeting and omits unconfigured options", async () => {
  teamName = undefined;
  await waitOnExecutionContext(
    await open(admin, "messages", {
      CARL_CHANNEL_LEARNING: false,
      MCP_TOKEN_ENCRYPTION_KEY: "",
    }),
  );
  const [post] = posts();
  expect(post?.get("text")).toBe(
    "Hi <@U_ADMIN>! Carl is set up.\n\nDM me a question, or tag @Carl in a thread to get a summary or draft a reply.",
  );
  expect(post?.get("blocks")).not.toMatch(/onboarding:|GitHub|Add credits/);
});

it("omits pull requests when the GitHub App is configured without the coding sandbox", async () => {
  await waitOnExecutionContext(
    await open(admin, "messages", {
      GITHUB_APP_ID: "123",
      GITHUB_APP_SLUG: "carl-fixture",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
    }),
  );
  expect(posts()).toHaveLength(1);
  expect(posts()[0]?.get("text")).not.toContain("pull request");
});
