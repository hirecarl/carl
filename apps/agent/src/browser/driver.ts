import { UpstreamError, ValidationError, publicPage } from "@carl/core";
import { z } from "zod";
import { CdpConnection } from "./cdp.js";
import { pageScript } from "./page-script.js";

const api = "http://browser/v1/devtools/browser";
/** Cloudflare closes a browser that gets no command for this long, so a crash can't leave one on. */
export const browserIdleSeconds = 60;
const linkSeconds = 60;
const loadMs = 10_000;
/** After a page loads or an action runs, for the page's own scripts to draw. */
const settleMs = 700;
const viewport = { width: 1_280, height: 800, deviceScaleFactor: 1, mobile: false };

const acquired = z.object({ sessionId: z.string().min(1).max(128) });
const attached = z.object({
  sessionId: z.string(),
  targetInfo: z.object({ targetId: z.string(), type: z.string() }),
});
// The rest of a paused request, such as its body and headers, is never read.
const paused = z.object({
  requestId: z.string(),
  request: z.object({ url: z.string(), method: z.string() }),
  resourceType: z.string(),
});
const dialog = z.object({ type: z.string() });
const targets = z.object({
  targetInfos: z.array(z.object({ targetId: z.string(), url: z.string() })),
});
const evaluated = z.object({
  result: z.object({ value: z.unknown().optional() }),
  exceptionDetails: z.unknown().optional(),
});
const named = z.object({ name: z.string(), value: z.string() });

const pageText = z.object({
  url: z.string(),
  title: z.string(),
  text: z.string(),
  total: z.int(),
});
const pagePlan = z.union([
  z.object({ error: z.enum(["gone", "file", "not_field", "secret", "disabled", "option"]) }),
  z.object({
    url: z.string(),
    fills: z.array(named),
    others: z.array(named),
    hidden: z.int(),
    button: z
      .object({
        kind: z.enum(["link", "disclosure", "control", "field"]),
        name: z.string(),
        href: z.string(),
        nearby: z.string(),
      })
      .optional(),
    sends: z.object({ action: z.string(), method: z.string() }).optional(),
  }),
]);
export type PageText = z.output<typeof pageText>;
export type PagePlan = Exclude<z.output<typeof pagePlan>, { error: string }>;

/**
 * The only requests Carl still sees while a member has control: ones to addresses that are
 * private by their spelling. Everything else, passwords included, passes without Carl.
 */
const privatePatterns = [
  "http://*",
  "https://[*",
  "https://localhost*",
  "https://*.localhost*",
  "https://*.local/*",
  "https://*.internal/*",
  ...["0", "10", "127", "169.254", "192.168"].map((range) => `https://${range}.*`),
  ...Array.from({ length: 16 }, (_, index) => `https://172.${String(16 + index)}.*`),
];

/** Fetch can't pause these, so pages don't get them. Carl uses one tab, so nor do pop-ups. */
const removeChannels = `(() => {
  for (const name of ["WebSocket", "WebSocketStream", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection", "SharedWorker"])
    try { delete globalThis[name]; } catch {}
  try { delete Navigator.prototype.serviceWorker; } catch {}
  if (typeof window !== "undefined") window.open = () => null;
})()`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const planErrors = {
  gone: "That control is no longer on the page. Read the page again.",
  file: "Carl can't upload files.",
  not_field: "That is not a field. Use click for buttons and links.",
  secret:
    "Carl doesn't type passwords, codes or card numbers. Call hand_over so the member can do that part.",
  disabled: "That control is turned off on the page.",
  option: "That list has no such option. Use one of the options shown.",
};

interface DriverOptions {
  /** Called with the session's ID before anything else, so a restart can close it. */
  readonly onSession: (id: string) => Promise<void>;
  readonly resolves: (host: string) => Promise<boolean>;
}

declare global {
  /** Not in a committed config: a deployment adds the binding to turn the browser on. */
  interface __BaseEnv_Env {
    BROWSER?: BrowserRun;
  }
}

/** What Carl uses of Browser Run. */
export type BrowserBinding = Pick<BrowserRun, "fetch" | "getLiveView">;

/** Closes a browser by its session ID. */
export async function closeBrowser(browser: BrowserBinding, id: string) {
  const response = await browser.fetch(`${api}/${encodeURIComponent(id)}`, { method: "DELETE" });
  await response.body?.cancel();
  // A session that already ended is as good as closed.
  if (!response.ok && response.status !== 404)
    throw new UpstreamError(`Closing the browser failed: ${String(response.status)}`);
}

/**
 * One tab in one Cloudflare Browser Run session (ADR 0054). While Carl drives, every request of
 * the page is paused and checked. While a member has control, Carl can't read or touch the page.
 */
export class BrowserDriver {
  private readonly cdp: CdpConnection;
  /** DevTools sessions by target: the tab, its frames and its workers. */
  private readonly sessions = new Map<string, string>();
  private readonly hosts = new Map<string, Promise<boolean>>();
  private tab = { target: "", session: "" };
  private creating: Promise<unknown> = Promise.resolve();
  private handedOver = false;
  /** Set for a click that may only show more of the page: requests that send data fail. */
  private readOnly = false;
  private loading: { readonly done: Promise<void>; readonly finish: () => void } | undefined;
  private dialogs = 0;

  private constructor(
    private readonly browser: BrowserBinding,
    readonly id: string,
    socket: WebSocket,
    private readonly resolves: DriverOptions["resolves"],
  ) {
    this.cdp = new CdpConnection(socket, ({ method, params, sessionId }) => {
      this.receive(method, params, sessionId);
    });
  }

  /** source: https://developers.cloudflare.com/browser-run/cdp/ */
  static async open(browser: BrowserBinding, { onSession, resolves }: DriverOptions) {
    const response = await browser.fetch(
      `${api}?keep_alive=${String(browserIdleSeconds * 1_000)}`,
      { method: "POST" },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamError(`Starting a browser failed: ${String(response.status)}`);
    }
    const { sessionId } = acquired.parse(await response.json());
    await onSession(sessionId);
    const { webSocket } = await browser.fetch(`${api}/${encodeURIComponent(sessionId)}`, {
      headers: { upgrade: "websocket" },
    });
    if (!webSocket) throw new UpstreamError("The browser refused the connection");
    const driver = new BrowserDriver(browser, sessionId, webSocket, resolves);
    try {
      await driver.start();
    } catch (error) {
      driver.disconnect();
      throw error;
    }
    return driver;
  }

  get isOpen() {
    return this.cdp.isOpen;
  }

  private async start() {
    await this.cdp.command("Browser.setDownloadBehavior", { behavior: "deny" });
    // Held until Carl's own tab exists, so a tab from the page is never taken for it.
    this.creating = this.cdp
      .command("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      })
      .then(() => this.newTab());
    await this.creating;
  }

  private async newTab() {
    const { targetId } = await this.cdp.send(
      "Target.createTarget",
      { url: "about:blank" },
      z.object({ targetId: z.string() }),
    );
    const { sessionId } = await this.cdp.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      z.object({ sessionId: z.string() }),
    );
    this.tab = { target: targetId, session: sessionId };
    this.sessions.set(targetId, sessionId);
    await this.guard(sessionId);
    await this.cdp.command("Page.enable", {}, sessionId);
    await this.cdp.command("Emulation.setDeviceMetricsOverride", viewport, sessionId);
    await this.cdp.command(
      "Page.setInterceptFileChooserDialog",
      { enabled: true, cancel: true },
      sessionId,
    );
  }

  /** Puts a page or frame behind Carl's request check. */
  private async guard(sessionId: string) {
    const patterns = (this.handedOver ? privatePatterns : ["*"]).map((urlPattern) => ({
      urlPattern,
    }));
    await Promise.all([
      this.cdp.command("Fetch.enable", { patterns }, sessionId),
      this.cdp.command(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: removeChannels, runImmediately: true },
        sessionId,
      ),
      this.cdp.command(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        sessionId,
      ),
    ]);
  }

  private receive(method: string, params: unknown, sessionId: string | undefined) {
    switch (method) {
      case "Target.attachedToTarget":
        void this.attach(attached.parse(params)).catch(() => {
          // Something the page opened escaped the request check, so nothing may continue.
          this.disconnect();
        });
        return;
      case "Fetch.requestPaused":
        void this.decide(paused.parse(params), sessionId);
        return;
      case "Page.javascriptDialogOpening":
        void this.dismiss(dialog.parse(params), sessionId);
        return;
      case "Page.frameStartedLoading":
        if (this.isTab(params, sessionId)) this.startLoading();
        return;
      case "Page.loadEventFired":
        if (sessionId === this.tab.session) this.loading?.finish();
    }
  }

  private isTab(params: unknown, sessionId: string | undefined) {
    const frame = z.object({ frameId: z.string() }).safeParse(params).data;
    return sessionId === this.tab.session && frame?.frameId === this.tab.target;
  }

  private startLoading() {
    if (this.loading) return;
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.loading = { done, finish };
  }

  private async loaded() {
    if (this.loading) await Promise.race([this.loading.done, sleep(loadMs)]);
    this.loading = undefined;
    await sleep(settleMs);
  }

  private async attach({ sessionId, targetInfo: { targetId, type } }: z.output<typeof attached>) {
    if (type === "iframe") {
      this.sessions.set(targetId, sessionId);
      const guarded = this.guard(sessionId);
      const resumed = this.cdp.command("Runtime.runIfWaitingForDebugger", {}, sessionId);
      // A frame that is already gone needs no guard.
      await Promise.all([guarded, resumed]).catch(async (error: unknown) => {
        this.sessions.delete(targetId);
        if (await this.exists(targetId)) throw error;
      });
      return;
    }
    if (type === "worker") {
      // The tab pauses a worker's requests. Only its other channels need removing.
      await Promise.allSettled([
        this.cdp.command("Runtime.evaluate", { expression: removeChannels }, sessionId),
        this.cdp.command("Runtime.runIfWaitingForDebugger", {}, sessionId),
      ]);
      return;
    }
    if (type === "page") {
      await this.creating;
      if (targetId === this.tab.target) {
        await this.cdp.command("Runtime.runIfWaitingForDebugger", {}, sessionId);
        return;
      }
    }
    if (["page", "service_worker", "shared_worker"].includes(type))
      await this.cdp.command("Target.closeTarget", { targetId }).catch(() => undefined);
  }

  private async exists(targetId: string) {
    const { targetInfos } = await this.cdp.send("Target.getTargets", {}, targets);
    return targetInfos.some((target) => target.targetId === targetId);
  }

  /** Lets a paused request go on, or fails it. An error counts as a refusal. */
  private async decide(
    { requestId, request, resourceType }: z.output<typeof paused>,
    sessionId: string | undefined,
  ) {
    const allowed = await this.allowed(request, resourceType).catch(() => false);
    const [method, params] = allowed
      ? ["Fetch.continueRequest", { requestId }]
      : ["Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }];
    // The page can drop a request while Carl decides.
    await this.cdp.command(method, params, sessionId).catch(() => undefined);
  }

  private async allowed(
    { url: address, method }: { readonly url: string; readonly method: string },
    resourceType: string,
  ) {
    const url = publicPage(address);
    if (!url) return false;
    if (this.readOnly && !["GET", "HEAD", "OPTIONS"].includes(method)) return false;
    // Whole pages and frames are checked by DNS too. Doing it for every image would be slow.
    return resourceType !== "Document" || this.publicHost(url.hostname);
  }

  private publicHost(host: string) {
    const known = this.hosts.get(host) ?? this.resolves(host);
    this.hosts.set(host, known);
    return known;
  }

  private async dismiss({ type }: z.output<typeof dialog>, sessionId: string | undefined) {
    // While a member has control, their questions are theirs to answer.
    if (this.handedOver && (type === "confirm" || type === "prompt")) return;
    this.dialogs++;
    const accept = type === "alert" || type === "beforeunload";
    await this.cdp
      .command("Page.handleJavaScriptDialog", { accept }, sessionId)
      .catch(() => undefined);
  }

  /** Every read and action goes through here. */
  private assertDriving() {
    if (this.handedOver) throw new ValidationError("The member has control of the browser.");
  }

  async navigate(address: string) {
    this.assertDriving();
    const url = publicPage(address);
    if (!url || !(await this.publicHost(url.hostname)))
      throw new ValidationError("Carl can open only public https addresses.");
    this.readOnly = false;
    this.loading = undefined;
    this.startLoading();
    const { errorText, loaderId } = await this.cdp.send(
      "Page.navigate",
      { url: url.href },
      z.object({ errorText: z.string().optional(), loaderId: z.string().optional() }),
      this.tab.session,
    );
    if (errorText)
      throw new ValidationError(
        "The page didn't open: it is unavailable, starts a download, or leads to an address Carl blocks.",
      );
    // Without a loader, only the part after # changed.
    if (!loaderId) this.loading = undefined;
    await this.loaded();
  }

  async back() {
    this.assertDriving();
    const { currentIndex, entries } = await this.cdp.send(
      "Page.getNavigationHistory",
      {},
      z.object({
        currentIndex: z.int(),
        entries: z.array(z.object({ url: z.string() })),
      }),
      this.tab.session,
    );
    // A page that failed to open leaves an entry too.
    const previous = entries.slice(0, currentIndex).findLast(({ url }) => publicPage(url))?.url;
    if (!previous) throw new ValidationError("There is no earlier page to go back to.");
    await this.navigate(previous);
  }

  /** Runs in an isolated world made for the document that is showing now. */
  private async evaluate<Output>(expression: string, output: z.ZodType<Output>) {
    this.assertDriving();
    const { executionContextId } = await this.cdp.send(
      "Page.createIsolatedWorld",
      { frameId: this.tab.target, worldName: "carl" },
      z.object({ executionContextId: z.int() }),
      this.tab.session,
    );
    const { result, exceptionDetails } = await this.cdp.send(
      "Runtime.evaluate",
      {
        expression: `${pageScript};\n${expression}`,
        contextId: executionContextId,
        returnByValue: true,
        userGesture: true,
      },
      evaluated,
      this.tab.session,
    );
    if (exceptionDetails) throw new UpstreamError("The page could not be read");
    return output.parse(result.value);
  }

  read(offset: number, size: number): Promise<PageText> {
    return this.evaluate(`carl.read(${JSON.stringify(offset)}, ${JSON.stringify(size)})`, pageText);
  }

  /** Describes an action for approval and remembers the page as it is. Changes nothing. */
  async plan(
    id: string,
    button: number | undefined,
    fields: readonly { readonly ref: number; readonly value: string }[],
  ): Promise<PagePlan> {
    const call = [id, button ?? null, fields].map((value) => JSON.stringify(value)).join(", ");
    const plan = await this.evaluate(`carl.plan(${call})`, pagePlan);
    if ("error" in plan) throw new ValidationError(planErrors[plan.error]);
    return plan;
  }

  /**
   * Does what `plan` described, only if the page is still the same. "filled" means it typed but
   * the page then differed from what was approved, so it pressed nothing.
   */
  async act(id: string, options: { readonly readOnly: boolean }) {
    this.readOnly = options.readOnly;
    this.loading = undefined;
    const done = await this.evaluate(
      `carl.act(${JSON.stringify(id)})`,
      z.enum(["done", "changed", "filled"]),
    );
    await sleep(settleMs);
    if (this.isLoading()) await this.loaded();
    return done;
  }

  private isLoading() {
    return this.loading !== undefined;
  }

  /** How many dialogs the page opened since the last call. Carl closes them unanswered. */
  takeDialogs() {
    const count = this.dialogs;
    this.dialogs = 0;
    return count;
  }

  async screenshot() {
    this.assertDriving();
    const { data } = await this.cdp.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 70 },
      z.object({ data: z.base64() }),
      this.tab.session,
    );
    return Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  }

  /** Gives the page to the member: from here Carl can't read it, and sees none of its requests. */
  async handOver() {
    this.handedOver = true;
    this.readOnly = false;
    for (const [target, session] of this.sessions) {
      await this.guard(session).catch(async (error: unknown) => {
        this.sessions.delete(target);
        if (await this.exists(target)) throw error;
      });
    }
  }

  /**
   * Takes the page back in a fresh tab at the same address and closes the member's one. That ends
   * any live view and drops what was typed but not submitted. Cookies, and so sign-ins, stay.
   * A `ValidationError` means Carl has a blank tab because the address can't be opened. After any
   * other error the browser must be closed.
   */
  async takeBack() {
    const old = this.tab.target;
    const { targetInfos } = await this.cdp.send("Target.getTargets", {}, targets);
    const address = targetInfos.find(({ targetId }) => targetId === old)?.url ?? "";
    this.handedOver = false;
    this.sessions.clear();
    this.creating = this.newTab();
    await this.creating;
    await this.cdp.command("Target.closeTarget", { targetId: old });
    await this.navigate(address);
  }

  /**
   * A link to the tab, usable by whoever holds it: it must be shown only to the member who asked.
   * source: https://developers.cloudflare.com/browser-run/features/live-view/
   */
  async liveLink(control: boolean) {
    const { devtoolsFrontendUrl } = await this.browser.getLiveView(this.id, {
      mode: "tab",
      targetId: this.tab.target,
      expiresInMs: linkSeconds * 1_000,
      ...(control ? {} : { guardrails: { mode: "readonly" } }),
    });
    return z.url({ protocol: /^https$/ }).parse(devtoolsFrontendUrl);
  }

  /** Counts as use, so Cloudflare keeps the browser open while a member decides. */
  ping() {
    return this.cdp.command("Browser.getVersion");
  }

  disconnect() {
    this.cdp.close();
  }
}
