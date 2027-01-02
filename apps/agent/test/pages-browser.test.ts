import { memberId, workspaceId } from "@carl/core";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import worker from "../src/index.js";

/**
 * Opens a published page in a real Chrome, with the worst HTML put in the store directly, past the
 * checks Carl makes before it publishes. What stops it here is the page's headers alone. Run with
 * `pnpm --filter @carl/agent test:browser`.
 */
const pagesOrigin = "https://carl-pages.test";
const dashboard = "https://carl.example.test";
const team = workspaceId.parse("T_BROWSER_PAGES");

const attack = `<h1>Report</h1>
  <script>document.title = "ran"; fetch("${dashboard}/steal-script")</script>
  <img src="https://evil.example.com/pixel" onerror="document.title = 'ran'; fetch('${dashboard}/steal-onerror')">
  <svg onload="document.title = 'ran'"><script>document.title = "ran"</script></svg>
  <iframe src="${dashboard}/app"></iframe>
  <link rel="stylesheet" href="https://evil.example.com/a.css">
  <link rel="dns-prefetch" href="https://evil.example.com"><link rel="preload" as="image" href="https://evil.example.com/b">
  <style>@import "https://evil.example.com/c.css"; h1 { background: url(https://evil.example.com/d) } .ok { color: rgb(1, 2, 3) }</style>
  <p class="ok">Styled</p>
  <meta http-equiv="refresh" content="0;url=https://evil.example.com/refresh">
  <form action="${dashboard}/app/pages" method="post"><button id="send">Send</button></form>
  <a id="js" href="javascript:document.title='ran'">Run</a>
  <a id="out" href="${dashboard}/app" target="_blank">Dashboard</a>`;

const reply = z.looseObject({
  id: z.int().optional(),
  method: z.string().optional(),
  sessionId: z.string().optional(),
  params: z.looseObject({}).optional(),
  result: z.looseObject({}).optional(),
  error: z.looseObject({}).optional(),
});
const paused = z.object({
  requestId: z.string(),
  request: z.object({
    url: z.string(),
    method: z.string(),
    headers: z.record(z.string(), z.string()),
  }),
});

/** Every request Chrome made, and the one connection that answers them. */
const requests: z.output<typeof paused>["request"][] = [];
let socket: WebSocket;
let sessionId: string | undefined;
let next = 0;
const waiting = new Map<number, (value: z.output<typeof reply>) => void>();

function send(method: string, params: object = {}, session = sessionId) {
  const id = ++next;
  return new Promise<z.output<typeof reply>>((resolve) => {
    waiting.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params, ...(session && { sessionId: session }) }));
  });
}

/** Answers for the pages address with the real Worker, and for every other site with a page. */
async function answer({ requestId, request }: z.output<typeof paused>, session?: string) {
  requests.push(request);
  const { url, method, headers } = request;
  const response = url.startsWith(pagesOrigin)
    ? await worker.fetch(new Request(url, { method, headers }), env, createExecutionContext())
    : new Response("<title>Other site</title>", {
        headers: {
          "content-type": "text/html",
          "access-control-allow-origin": "*",
          "set-cookie": "dashboard=secret; Path=/; Secure; SameSite=None",
        },
      });
  const bytes = new Uint8Array(await response.arrayBuffer());
  await send(
    "Fetch.fulfillRequest",
    {
      requestId,
      responseCode: response.status,
      responseHeaders: [...response.headers].map(([name, value]) => ({ name, value })),
      body: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
    },
    session,
  );
}

const evaluate = async (expression: string) => {
  const { result } = await send("Runtime.evaluate", { expression, returnByValue: true });
  return z
    .object({
      result: z.looseObject({ value: z.unknown().optional() }),
      exceptionDetails: z.unknown(),
    })
    .partial({ exceptionDetails: true })
    .parse(result);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500));

async function open(url: string) {
  requests.length = 0;
  await send("Page.navigate", { url });
  await settle();
}

const network = setupNetwork();
beforeAll(async () => {
  network.enable();
  // Self-hosted Carl serves pages for the workspace of its bot token only.
  network.use(
    http.post("https://slack.com/api/auth.test", () =>
      HttpResponse.json({ ok: true, team_id: team }),
    ),
  );
  if (!env.BROWSER) throw new Error("Expected the local browser binding");
  const started = await env.BROWSER.fetch("http://browser/v1/devtools/browser", { method: "POST" });
  const { sessionId: browserId } = z.object({ sessionId: z.string() }).parse(await started.json());
  const connected = await env.BROWSER.fetch(`http://browser/v1/devtools/browser/${browserId}`, {
    headers: { upgrade: "websocket" },
  });
  if (!connected.webSocket) throw new Error("Expected a browser connection");
  socket = connected.webSocket;
  socket.accept();
  socket.addEventListener("message", ({ data }) => {
    const event = reply.parse(JSON.parse(String(data)));
    if (event.id !== undefined) waiting.get(event.id)?.(event);
    if (event.method === "Fetch.requestPaused")
      void answer(paused.parse(event.params), event.sessionId);
  });
  const created = await send("Target.createTarget", { url: "about:blank" });
  const { targetId } = z.object({ targetId: z.string() }).parse(created.result);
  const attached = await send("Target.attachToTarget", { targetId, flatten: true });
  sessionId = z.object({ sessionId: z.string() }).parse(attached.result).sessionId;
  await send("Page.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
}, 90_000);
afterAll(async () => {
  network.disable();
  await send("Browser.close", {}, "").catch(() => undefined);
});

it("gives a hostile page no script, network, cookie, form or way to the dashboard", async () => {
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  const caller = { workspaceId: team, memberId: memberId.parse("U_BEN"), orgId: undefined };
  const draft = { title: "Report", html: "<h1>Safe</h1>", files: [], private: false };
  const { text } = await agent.publishPage({ ...caller, channelId: "D1" }, draft);
  const link = /https:\S+/.exec(text)?.[0] ?? "";
  await runInDurableObject(agent, (_agent, { storage }) => {
    storage.sql.exec("UPDATE page_versions SET html = ?", attack);
    storage.sql.exec("UPDATE pages SET public_version = 1");
  });

  // The visitor is signed in to the dashboard in the same browser.
  await open(`${dashboard}/app`);
  expect((await evaluate("document.cookie")).result.value).toBe("dashboard=secret");

  await open(link);
  // The page is there, with its own styles. Chrome's debugger may run script the page can't.
  expect((await evaluate("document.querySelector('h1').textContent")).result.value).toBe("Report");
  const color = await evaluate("getComputedStyle(document.querySelector('.ok')).color");
  expect(color.result.value).toBe("rgb(1, 2, 3)");
  // No script ran, and nothing but the page itself was requested.
  expect((await evaluate("document.title")).result.value).toBe("Report");
  expect(requests.map(({ url }) => url).filter((url) => !url.endsWith("/favicon.ico"))).toEqual([
    link,
  ]);
  // Even a script would have no origin, so no cookies and no storage.
  expect((await evaluate("self.origin")).result.value).toBe("null");
  for (const expression of ["document.cookie", "localStorage.length"])
    expect((await evaluate(expression)).exceptionDetails).toBeDefined();

  // Clicks on the form and on a script link do nothing.
  for (const id of ["send", "js"]) await evaluate(`document.getElementById("${id}").click()`);
  await settle();
  expect((await evaluate("document.title")).result.value).toBe("Report");
  expect(requests.filter(({ method }) => method === "POST")).toEqual([]);

  // The dashboard can't be made to show a page, nor a page the dashboard.
  await open(`${dashboard}/app`);
  await evaluate(
    `document.body.append(Object.assign(document.createElement("iframe"), { src: "${link}" }))`,
  );
  await settle();
  const frame = await evaluate("String(document.querySelector('iframe').contentDocument)");
  expect(frame.result.value).toBe("null");
}, 90_000);
