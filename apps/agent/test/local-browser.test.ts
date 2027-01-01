import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { BrowserDriver, closeBrowser } from "../src/browser/driver.js";
import { answer, site } from "./fixtures/test-site.js";
import type { BrowserBinding } from "../src/browser/driver.js";
import type { SiteRequest } from "./fixtures/test-site.js";

/**
 * The real driver and page script against a real local Chrome. Not part of `pnpm check`, because
 * it downloads Chrome: run it with `pnpm --filter @carl/agent test:browser`.
 *
 * The test site exists only here. This proxy sits between Carl and Chrome, and answers a request
 * for the site after Carl has let it continue, as the network would.
 */
const requests: SiteRequest[] = [];
/** Every message Chrome sent to Carl, to prove what Carl could not see. */
const toCarl: string[] = [];

const message = z.looseObject({
  id: z.int().optional(),
  method: z.string().optional(),
  sessionId: z.string().optional(),
  params: z.looseObject({}).optional(),
});
const pausedRequest = z.object({
  requestId: z.string(),
  request: z.object({
    url: z.string(),
    method: z.string(),
    postData: z.string().optional(),
    headers: z.record(z.string(), z.string()),
  }),
});

function withSite(browser: BrowserRun): BrowserBinding {
  const seen = new Map<string, z.output<typeof pausedRequest>>();
  let own = 1_000_000;
  const connect = (chrome: WebSocket) => {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    chrome.accept();
    const fulfil = (paused: z.output<typeof pausedRequest>, id: number, sessionId?: string) => {
      const { url, method, postData = "", headers } = paused.request;
      requests.push({ url, method, body: postData });
      const cookie = headers.Cookie ?? headers.cookie ?? "";
      const {
        status,
        headers: sent,
        body,
      } = answer(
        { url, method, body: postData },
        cookie.includes("session=1") || requests.some((r) => r.body.includes("hunter2")),
      );
      chrome.send(
        JSON.stringify({
          id,
          sessionId,
          method: "Fetch.fulfillRequest",
          params: {
            requestId: paused.requestId,
            responseCode: status,
            responseHeaders: Object.entries(sent).map(([name, value]) => ({ name, value })),
            body: btoa(body),
          },
        }),
      );
    };
    let narrow = false;
    server.addEventListener("message", ({ data }) => {
      const command = message.parse(JSON.parse(String(data)));
      const id = z.object({ requestId: z.string() }).safeParse(command.params).data?.requestId;
      const paused = id === undefined ? undefined : seen.get(id);
      if (command.method === "Fetch.continueRequest" && paused?.request.url.startsWith(site)) {
        fulfil(paused, command.id ?? 0, command.sessionId);
        return;
      }
      if (command.method === "Fetch.enable") {
        const { patterns } = z
          .object({ patterns: z.array(z.object({ urlPattern: z.string() })) })
          .parse(command.params);
        narrow = !patterns.some(({ urlPattern }) => urlPattern === "*");
        // During a take-over Carl pauses nothing here, so only this proxy sees the site.
        if (narrow) patterns.push({ urlPattern: `${site}/*` });
        chrome.send(JSON.stringify({ ...command, params: { patterns } }));
        return;
      }
      chrome.send(String(data));
    });
    chrome.addEventListener("message", ({ data }) => {
      const event = message.parse(JSON.parse(String(data)));
      if ((event.id ?? 0) >= 1_000_000) return;
      if (event.method === "Fetch.requestPaused") {
        const paused = pausedRequest.parse(event.params);
        seen.set(paused.requestId, paused);
        if (narrow && paused.request.url.startsWith(site)) {
          fulfil(paused, own++, event.sessionId);
          return;
        }
      }
      toCarl.push(String(data));
      server.send(String(data));
    });
    chrome.addEventListener("close", () => {
      server.close();
    });
    server.addEventListener("close", () => {
      chrome.close();
    });
    return client;
  };
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await browser.fetch(input, init);
      return response.webSocket
        ? new Response(null, { status: 101, webSocket: connect(response.webSocket) })
        : response;
    },
    getLiveView: (id, options) => browser.getLiveView(id, options),
  };
}

let driver: BrowserDriver;
let real: BrowserRun;
beforeEach(async () => {
  requests.length = 0;
  toCarl.length = 0;
  if (!env.BROWSER) throw new Error("Expected the local browser binding");
  real = env.BROWSER;
  driver = await BrowserDriver.open(withSite(real), {
    onSession: () => Promise.resolve(),
    resolves: (host) => Promise.resolve(host.endsWith("example.com")),
  });
}, 90_000);
afterEach(async () => {
  driver.disconnect();
  await closeBrowser(real, driver.id);
});

/** The number the page text gives a control. */
function ref(text: string, control: string) {
  const line = new RegExp(`\\[(\\d+) [a-z-]+ "${control}"`).exec(text);
  if (!line?.[1]) throw new Error(`No ${control} in ${text}`);
  return Number(line[1]);
}
const read = async () => (await driver.read(0, 8_000)).text;
const paths = () =>
  requests
    .map(({ method, url }) => `${method} ${new URL(url).pathname}`)
    .filter((path) => path !== "GET /favicon.ico");

it("reads a page, and blocks private addresses, redirects to them, pop-ups and sockets", async () => {
  await driver.navigate(`${site}/`);
  const text = await read();
  expect(text).toContain("# Shop");
  expect(text).toContain("Two chairs in stock.");
  expect(text).toMatch(/\[\d+ link "Chairs"\]/);
  expect(text).toContain('{"socket":"undefined","popup":"null","private":"blocked"}');
  expect(paths()).toContain("GET /api/stock");
  expect(paths()).not.toContain("GET /popup");
  expect(toCarl.join()).toContain("https://192.168.1.1/frame");
  await expect(driver.navigate(`${site}/private-redirect`)).rejects.toThrow("didn't open");
  for (const url of ["https://127.0.0.1/", "http://example.com/", "https://unknown.example.org/"])
    await expect(driver.navigate(url)).rejects.toThrow("public https");
  const image = await driver.navigate(`${site}/chairs`).then(() => driver.screenshot());
  expect([...image.slice(0, 2)]).toEqual([0xff, 0xd8]);
  await driver.back();
  expect((await driver.read(0, 100)).title).toBe("Shop");
}, 90_000);

it("opens a menu but stops the data its click would send", async () => {
  await driver.navigate(`${site}/`);
  const menu = ref(await read(), "Menu");
  const plan = await driver.plan("p", menu, []);
  expect(plan.button?.kind).toBe("disclosure");
  expect(await driver.act("p", { readOnly: true })).toBe("done");
  expect(await read()).toContain('link "Sale"');
  expect(paths()).not.toContain("POST /menu-log");
}, 90_000);

it("fills in and sends exactly what was planned, once", async () => {
  await driver.navigate(`${site}/contact`);
  const text = await read();
  const send = ref(text, "Send message");
  const fields = [
    { ref: ref(text, "Email"), value: "a@example.com" },
    { ref: ref(text, "Topic"), value: "Help" },
    { ref: ref(text, "Message"), value: "Hello, two chairs" },
    { ref: ref(text, "Send me a copy"), value: "true" },
  ];
  const plan = await driver.plan("p", send, fields);
  expect(plan).toMatchObject({
    fills: [
      { name: "Email", value: "a@example.com" },
      { value: "Help" },
      { value: "Hello, two chairs" },
      { value: "true" },
    ],
    hidden: 1,
    button: { name: "Send message", kind: "control" },
    sends: { action: `${site}/contact`, method: "POST" },
  });
  expect(paths()).not.toContain("POST /contact");
  expect(await driver.act("p", { readOnly: false })).toBe("done");
  expect(await read()).toContain("Thank you");
  expect(requests.filter(({ method }) => method === "POST")).toEqual([
    {
      method: "POST",
      url: `${site}/contact`,
      body: expect.stringContaining("email=a%40example.com&topic=h&message=Hello") as string,
    },
  ]);
  expect(await driver.act("p", { readOnly: false })).toBe("changed");
}, 90_000);

it("does nothing when the page changed after the plan, and doesn't press when typing changes it", async () => {
  await driver.navigate(`${site}/reacts`);
  let text = await read();
  await driver.plan("stale", ref(text, "Send"), []);
  await driver.plan("type", undefined, [{ ref: ref(text, "To"), value: "someone else" }]);
  expect(await driver.act("type", { readOnly: false })).toBe("done");
  expect(await driver.act("stale", { readOnly: false })).toBe("changed");
  text = await read();
  await driver.plan("p", ref(text, "Send"), [{ ref: ref(text, "Name"), value: "Ada" }]);
  expect(await driver.act("p", { readOnly: false })).toBe("filled");
  expect(paths()).toEqual(["GET /reacts"]);
}, 90_000);

it("never reads or fills secrets", async () => {
  await driver.navigate(`${site}/login`);
  const text = await read();
  expect(text).toContain('private field "Password"');
  expect(text).toContain('private field "One-time code"');
  const password = ref(text.replaceAll("private field", "private"), "Password");
  await expect(driver.plan("p", undefined, [{ ref: password, value: "hunter2" }])).rejects.toThrow(
    "hand_over",
  );
  const plan = await driver.plan("q", ref(text, "Sign in"), []);
  expect(plan.others.map(({ value }) => value)).toEqual(["", "(hidden)", "(hidden)"]);
  expect(toCarl.join()).not.toMatch(/prefilled-secret|"123456"/);
}, 90_000);

it("sees nothing during a take-over, and takes back a signed-in page in a new tab", async () => {
  await driver.navigate(`${site}/login`);
  await driver.handOver();
  toCarl.length = 0;
  const calls: (() => Promise<unknown>)[] = [
    () => driver.read(0, 10),
    () => driver.screenshot(),
    () => driver.plan("p", 1, []),
    () => driver.act("p", { readOnly: false }),
    () => driver.navigate(site),
    () => driver.back(),
  ];
  for (const call of calls)
    await expect(Promise.resolve().then(call)).rejects.toThrow("member has control");

  // The member types and submits through a connection of their own, as Live View does.
  const member = await real.fetch(`http://browser/v1/devtools/browser/${driver.id}`, {
    headers: { upgrade: "websocket" },
  });
  const socket = member.webSocket;
  if (!socket) throw new Error("Expected a second connection");
  socket.accept();
  let id = 0;
  const send = (method: string, params: object, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const own = ++id;
      const listen = ({ data }: MessageEvent) => {
        const reply = JSON.parse(String(data)) as { id?: number; result: Record<string, unknown> };
        if (reply.id !== own) return;
        socket.removeEventListener("message", listen);
        resolve(reply.result);
      };
      socket.addEventListener("message", listen);
      socket.send(JSON.stringify({ id: own, method, params, sessionId }));
    });
  const { targetInfos } = (await send("Target.getTargets", {})) as {
    targetInfos: { targetId: string; url: string }[];
  };
  const target = targetInfos.find(({ url }) => url.startsWith(site));
  const attached = await send("Target.attachToTarget", {
    targetId: target?.targetId,
    flatten: true,
  });
  await send(
    "Runtime.evaluate",
    {
      expression: `document.querySelector("[name=pw]").value = "hunter2"; fetch("https://10.1.2.3/x").catch(() => 0); fetch("/private-redirect").catch(() => 0); setTimeout(() => document.forms[0].submit(), 500)`,
    },
    String(attached.sessionId),
  );
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  socket.close();
  expect(requests.find(({ method }) => method === "POST")?.body).toContain("hunter2");
  expect(toCarl.join()).not.toContain("hunter2");
  expect(toCarl.join()).toContain("https://10.1.2.3/x");
  // A redirect to a private address is caught too.
  expect(toCarl.join()).toContain("https://127.0.0.1/admin");

  await driver.takeBack();
  const page = await driver.read(0, 100);
  expect(page).toMatchObject({ title: "Account", text: "Welcome back" });
}, 90_000);

it("says when a field holds more than the approval card shows", async () => {
  await driver.navigate(`${site}/draft`);
  const { text } = await driver.read(0, 8_000);
  const button = Number(/\[(\d+) button "Send"/.exec(text)?.[1]);
  const { others } = await driver.plan("draft", button, []);
  expect(others[0]?.value).toBe(`${"a".repeat(300)}… (10 more characters not shown)`);
});
