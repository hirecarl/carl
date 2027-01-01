import { z } from "zod";
import type { BrowserBinding } from "../../src/browser/driver.js";

interface FakePage {
  readonly title: string;
  readonly text: string;
  /** What `carl.plan` answers, whatever the model points at. */
  readonly plan?: object;
  /** What `carl.act` answers. */
  readonly act?: "done" | "changed" | "filled";
  /** Where the action leads. */
  readonly leadsTo?: string;
  readonly redirectsTo?: string;
}

const command = z.object({
  id: z.int(),
  method: z.string(),
  params: z.looseObject({}),
  sessionId: z.string().optional(),
});

/** Cloudflare Browser Run without a browser: scripted pages behind the same protocol. */
export class FakeBrowser {
  readonly open = new Set<string>();
  readonly closed: string[] = [];
  /** Every command Carl sent, by method. */
  readonly commands: { method: string; params: Record<string, unknown> }[] = [];
  readonly planned: unknown[] = [];
  readonly acted: string[] = [];
  readonly links: {
    mode?: string;
    targetId?: string;
    expiresInMs?: number;
    guardrails?: object;
  }[] = [];
  readonly blocked: string[] = [];
  /** Statuses for the next starts and closes; then they succeed. */
  startStatus: number[] = [];
  closeStatus: number[] = [];
  /** Methods that end the connection instead of answering. */
  readonly dropsOn = new Set<string>();
  address = "about:blank";
  private tabs = 0;
  private sessions = 0;
  private socket: WebSocket | undefined;
  private request = 0;
  private readonly waiting = new Map<string, (allowed: boolean) => void>();

  constructor(readonly pages: Record<string, FakePage>) {}

  get binding(): BrowserBinding {
    return {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => this.fetch(input, init),
      getLiveView: (id, options = {}) => {
        this.links.push(options);
        return Promise.resolve({
          id: "tab",
          options: { mode: "tab" },
          webSocketDebuggerUrl: "wss://live.browser.run/",
          devtoolsFrontendUrl: `https://live.browser.run/ui/view?wss=${id}&jwt=live-secret-${String(this.links.length)}`,
        });
      },
    };
  }

  /** The connection ends without a word, as when Cloudflare closes the session. */
  drop() {
    this.socket?.close();
  }

  private fetch(input: RequestInfo | URL, init: RequestInit = {}) {
    const url = new URL(input instanceof Request ? input.url : input);
    const id = url.pathname.split("/")[4];
    if (init.method === "DELETE" && id) {
      const status = this.closeStatus.shift() ?? 200;
      if (status === 200) {
        this.open.delete(id);
        this.closed.push(id);
      }
      return Promise.resolve(Response.json({}, { status }));
    }
    if (init.method === "POST") {
      const status = this.startStatus.shift() ?? 200;
      if (status !== 200) return Promise.resolve(new Response("busy", { status }));
      const sessionId = `session-${String(++this.sessions)}`;
      this.open.add(sessionId);
      return Promise.resolve(Response.json({ sessionId }));
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    this.socket = server;
    server.addEventListener("message", ({ data }) => {
      const { id: number, method, params, sessionId } = command.parse(JSON.parse(String(data)));
      this.commands.push({ method, params });
      if (this.dropsOn.has(method)) {
        server.close();
        return;
      }
      void this.answer(method, params).then((result) => {
        server.send(JSON.stringify({ id: number, result, sessionId }));
      });
    });
    return Promise.resolve(new Response(null, { status: 101, webSocket: pair[0] }));
  }

  /** Asks Carl whether a request may go out, as an intercepting browser does. */
  ask(url: string, { method = "GET", resourceType = "Document" } = {}) {
    const requestId = String(++this.request);
    const decided = new Promise<boolean>((resolve) => this.waiting.set(requestId, resolve));
    this.socket?.send(
      JSON.stringify({
        method: "Fetch.requestPaused",
        params: { requestId, request: { url, method }, resourceType },
        sessionId: `tab-session-${String(this.tabs)}`,
      }),
    );
    return decided.then((allowed) => {
      if (!allowed) this.blocked.push(url);
      return allowed;
    });
  }

  private async load(address: string): Promise<{ errorText?: string; loaderId?: string }> {
    let url = address;
    for (;;) {
      if (!(await this.ask(url))) return { errorText: "net::ERR_BLOCKED_BY_CLIENT" };
      const next = this.pages[url]?.redirectsTo;
      if (!next) break;
      url = next;
    }
    this.address = url;
    return {};
  }

  private async answer(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "Target.createTarget":
        return { targetId: `tab-${String(++this.tabs)}` };
      case "Target.attachToTarget":
        return { sessionId: `tab-session-${String(this.tabs)}` };
      case "Target.getTargets":
        return {
          targetInfos: Array.from({ length: this.tabs }, (_, index) => ({
            targetId: `tab-${String(index + 1)}`,
            url: this.address,
          })),
        };
      case "Fetch.continueRequest":
      case "Fetch.failRequest":
        this.waiting.get(String(params.requestId))?.(method === "Fetch.continueRequest");
        return {};
      case "Page.navigate":
        return this.load(String(params.url));
      case "Page.createIsolatedWorld":
        return { executionContextId: 1 };
      case "Page.captureScreenshot":
        return { data: btoa("jpeg") };
      case "Runtime.evaluate":
        return { result: { value: this.evaluate(String(params.expression)) } };
      default:
        return {};
    }
  }

  private evaluate(expression: string) {
    const [, name, args] = /\ncarl\.(\w+)\((.*)\)$/s.exec(expression) ?? [];
    const page = this.pages[this.address] ?? { title: "Not found", text: "" };
    if (name === "read") {
      const [offset, size] = z.tuple([z.int(), z.int()]).parse(JSON.parse(`[${args ?? ""}]`));
      return {
        url: this.address,
        title: page.title,
        text: page.text.slice(offset, offset + size),
        total: page.text.length,
      };
    }
    if (name === "plan") {
      this.planned.push(JSON.parse(`[${args ?? ""}]`));
      return { url: this.address, fills: [], others: [], hidden: 0, ...page.plan };
    }
    this.acted.push(String(JSON.parse(args ?? "")));
    if ((page.act ?? "done") === "done" && page.leadsTo) this.address = page.leadsTo;
    return page.act ?? "done";
  }
}
