import {
  CarlError,
  ValidationError,
  browserLimits,
  holdsCardNumber,
  memberNamed,
  publicPage,
  reservationId,
  soundsConsequential,
  taskId,
  withAbort,
  workspaceId,
} from "@carl/core";
import type {
  BillingGate,
  BrowserAction,
  BrowserAnswer,
  BrowserAsk,
  BrowserRequest,
  MemberId,
  MicroUsd,
  PendingCall,
  ReservationId,
  TaskBrowser,
  TaskId,
  ThreadRef,
  WorkspaceId,
} from "@carl/core";
import { quoteBrowserCost } from "@carl/metering";
import { z } from "zod";
import { agentLogger, errorCode } from "../wiring/config.js";
import { BrowserDriver, browserIdleSeconds, closeBrowser } from "./driver.js";
import type { BrowserBinding, PagePlan } from "./driver.js";
import { resolvesPublicly } from "./public-host.js";

const storageKey = "browser";
const textSize = 8_000;
/** Held when a browser opens: the longest session, and the idle minute a crash can add. */
const reservedSeconds = browserLimits.sessionSeconds + browserIdleSeconds;
/** How often Carl checks an open browser. Well inside Cloudflare's idle minute. */
export const browserCheckSeconds = 20;

/** What a restart needs to close and pay for a browser that Carl was using. No page data. */
const record = z.object({
  workspaceId,
  taskId,
  reservation: reservationId,
  session: z.string().optional(),
  openedAt: z.int(),
  seenAt: z.int(),
  /** Set once the browser is closed and only the payment is left. */
  seconds: z.number().optional(),
});
type BrowserRecord = z.output<typeof record>;

export interface BrowserTaskContext {
  readonly id: TaskId;
  readonly ref: ThreadRef;
  readonly memberId: MemberId;
  /** The member's message. Sites it names open without another question. */
  readonly request: string;
  readonly billing: Pick<BillingGate, "reserve">;
  /** Tells the member that a browser is open, with its buttons. */
  readonly announce: () => Promise<void>;
}

interface WorkspaceCalls {
  claimBrowser(id: ReservationId, expiresAt: number): Promise<boolean>;
  releaseBrowser(id: ReservationId): Promise<void>;
  settle(id: ReservationId, actual: MicroUsd): Promise<void>;
  release(id: ReservationId): Promise<void>;
}

interface ThreadBrowserOptions {
  readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
  readonly binding: () => BrowserBinding | undefined;
  readonly workspace: (id: WorkspaceId) => Promise<WorkspaceCalls>;
  /** Starts or stops the regular call to `check`. It outlives a restart. */
  readonly watch: (on: boolean) => Promise<void>;
  readonly resolves?: (host: string) => Promise<boolean>;
}

interface Live {
  readonly task: TaskId;
  readonly memberId: MemberId;
  readonly driver: BrowserDriver;
  readonly record: BrowserRecord;
  steps: number;
  pages: number;
  screenshots: number;
  /** The member pressed Take control: Carl hands over at its next step. */
  wanted: boolean;
  handedOver: boolean;
  /** After a take-over an address can hold a sign-in token, so its query stays out of the model. */
  hideQuery: boolean;
  /** The site of the last page Carl read, for the take-over request. */
  site: string;
}

type BrowserCall = Extract<PendingCall, { kind: "browser" }>;
type Changing = Extract<BrowserAsk["tool"], "click_on_page" | "fill_in_page">;

const note = (text: string): BrowserAnswer => ({ kind: "note", text });
const closedText =
  "The browser is closed. Open it again only if the member still needs it; sign-ins are gone.";
const takeOverReason = "You asked to take control.";

/**
 * A thread's one cloud browser: opening, the rules for what Carl may do alone, take-over, limits,
 * payment and closing (ADR 0054). The page itself lives only in memory. After a restart, `check`
 * closes what is left and pays for it.
 */
export class ThreadBrowser {
  private live: Live | undefined;
  /** Opening or closing: `check` must not take the record for a crashed one. */
  private busy = false;

  constructor(private readonly options: ThreadBrowserOptions) {}

  /** The browser as one task sees it. */
  forTask(context: BrowserTaskContext): TaskBrowser {
    return {
      isOpen: () => this.liveFor(context.id) !== undefined,
      run: (request, signal) => this.guarded(() => this.run(context, request, signal)),
    };
  }

  /** The task's open browser, if Cloudflare hasn't closed it. */
  private liveFor(task: TaskId) {
    return this.live?.task === task && this.live.driver.isOpen ? this.live : undefined;
  }

  /** A browser failure becomes a note for the model. Spend limits pass through and end the task. */
  private async guarded(work: () => Promise<BrowserAnswer>): Promise<BrowserAnswer> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ValidationError) return note(error.message);
      if (error instanceof CarlError && error.code !== "upstream") throw error;
      agentLogger().warn("browser.failed", { code: errorCode(error) });
      return note("The browser didn't respond. Read the page to see where it is, or close it.");
    }
  }

  private async run(
    context: BrowserTaskContext,
    { action, toolCallId, readUntrusted }: BrowserRequest,
    signal: AbortSignal,
  ): Promise<BrowserAnswer> {
    const live = this.liveFor(context.id);
    if (action.action === "open") {
      const url = publicPage(action.url ?? "");
      if (!url)
        return note("Carl can open only public https addresses, without a sign-in in them.");
      if (live?.wanted) return this.handOver(live, takeOverReason);
      const free = !readUntrusted || memberNamed(url, context.request);
      if (!free || soundsConsequential(url.pathname + url.search))
        return ask("open_page", url.hostname, { address: url.href });
      return this.open(context, url.href, signal);
    }
    if (!live) return note(closedText);
    if (action.action === "close") {
      await this.close(context.id);
      return note("Carl closed the browser.");
    }
    if (live.wanted) return this.handOver(live, takeOverReason);
    if (++live.steps > browserLimits.steps)
      return note("This browser reached its step limit. Close it and answer with what you have.");
    return this.act(live, action, toolCallId);
  }

  private async act(
    live: Live,
    { action, ref, fields, offset, reason }: BrowserAction,
    toolCallId: string,
  ): Promise<BrowserAnswer> {
    switch (action) {
      case "back":
        countPage(live);
        await live.driver.back();
        return this.read(live);
      case "screenshot":
        if (++live.screenshots > browserLimits.screenshots)
          return note(
            `Carl takes up to ${String(browserLimits.screenshots)} screenshots per browser.`,
          );
        return { kind: "screenshot", bytes: await live.driver.screenshot() };
      case "hand_over":
        return this.handOver(live, reason ?? "Carl needs you to do the next step.");
      case "click":
        if (ref === undefined) return note("click needs a ref from the page.");
        return this.change(live, "click_on_page", toolCallId, ref, []);
      case "fill":
        if (!fields?.length) return note("fill needs at least one field.");
        if (fields.some(({ value }) => holdsCardNumber(value)))
          return note("Carl doesn't type card numbers. Call hand_over so the member can do it.");
        return this.change(live, "fill_in_page", toolCallId, ref, fields);
      default:
        return this.read(live, offset);
    }
  }

  /** Follows a link, opens a menu, or asks a member to approve anything else. */
  private async change(
    live: Live,
    tool: Changing,
    toolCallId: string,
    ref: number | undefined,
    fields: NonNullable<BrowserAction["fields"]>,
  ): Promise<BrowserAnswer> {
    const { driver } = live;
    const plan = await driver.plan(toolCallId, ref, fields);
    const { button } = plan;
    if (button && !fields.length && !soundsConsequential(button.name)) {
      if (button.kind === "link") {
        const url = publicPage(button.href);
        if (!url) return note("That link leads to an address Carl can't open.");
        // Carl follows the address itself, so the link's own scripts don't run.
        if (!soundsConsequential(url.pathname + url.search)) {
          countPage(live);
          await driver.navigate(url.href);
          return this.read(live);
        }
      }
      if (button.kind === "disclosure") {
        await driver.act(toolCallId, { readOnly: true });
        return this.read(live);
      }
    }
    return ask(tool, new URL(plan.url).hostname, planDetails(plan, live.hideQuery));
  }

  private async handOver(live: Live, reason: string): Promise<BrowserAnswer> {
    // Set first: from here nothing reads the page, whatever fails next.
    live.handedOver = true;
    live.wanted = false;
    try {
      await live.driver.handOver();
    } catch (error) {
      await this.close(live.task);
      throw error;
    }
    return ask("take_over_browser", live.site, { reason });
  }

  private async read(live: Live, offset = 0, result = ""): Promise<BrowserAnswer> {
    if (live.handedOver) throw new ValidationError("The member has control of the browser.");
    const page = await live.driver.read(offset, textSize);
    live.site = URL.parse(page.url)?.hostname ?? "";
    const end = offset + page.text.length;
    const dialogs = live.driver.takeDialogs();
    const lines = [
      ...(result ? [result] : []),
      `Address: ${shownAddress(page.url, live.hideQuery)}`,
      `Title: ${page.title}`,
      ...(dialogs ? ["The page showed a dialog. Carl closed it without agreeing to it."] : []),
      page.text || "(no readable text)",
      ...(end < page.total
        ? [`(${String(page.total - end)} more characters: read with offset ${String(end)})`]
        : []),
    ];
    return { kind: "page", text: lines.join("\n") };
  }

  private async open(
    context: BrowserTaskContext,
    address: string,
    signal: AbortSignal,
  ): Promise<BrowserAnswer> {
    const live = this.liveFor(context.id) ?? (await this.start(context));
    // A stop during the start closed nothing yet, so this is the last chance to notice it.
    if (signal.aborted) {
      await this.close(context.id);
      signal.throwIfAborted();
    }
    countPage(live);
    await live.driver.navigate(address);
    return this.read(live);
  }

  private async start(context: BrowserTaskContext): Promise<Live> {
    const { storage, binding, workspace, resolves = resolvesPublicly } = this.options;
    const browser = binding();
    if (!browser) throw new ValidationError("The browser isn't set up here.");
    if (this.live && this.live.task !== context.id && this.live.driver.isOpen)
      throw new ValidationError(
        "Another request in this thread is using the browser. Tell the member to finish that first.",
      );
    // Anything left over is closed and paid for before a new one starts.
    if (this.live) await this.close(this.live.task);
    if (await storage.get(storageKey)) {
      await this.check();
      if (await storage.get(storageKey))
        throw new ValidationError("The last browser is still closing. Try again in a minute.");
    }
    const { id: task, ref, memberId } = context;
    this.busy = true;
    try {
      const reservation = await context.billing.reserve({
        workspaceId: ref.workspaceId,
        memberId,
        taskId: task,
        kind: "sandbox",
        maxCost: quoteBrowserCost(reservedSeconds),
      });
      const now = Date.now();
      const opened: BrowserRecord = {
        workspaceId: ref.workspaceId,
        taskId: task,
        reservation: reservation.id,
        openedAt: now,
        seenAt: now,
      };
      const calls = await workspace(ref.workspaceId);
      try {
        await storage.put(storageKey, opened);
        await this.options.watch(true);
        if (!(await calls.claimBrowser(reservation.id, now + reservedSeconds * 1_000)))
          throw new ValidationError(
            `This workspace already has ${String(browserLimits.perWorkspace)} browsers open. Try again when one is done.`,
          );
        const driver = await BrowserDriver.open(browser, {
          onSession: async (session) => {
            opened.session = session;
            await storage.put(storageKey, opened);
          },
          resolves,
        });
        this.live = {
          task,
          memberId,
          driver,
          record: opened,
          steps: 0,
          pages: 0,
          screenshots: 0,
          wanted: false,
          handedOver: false,
          hideQuery: false,
          site: "",
        };
      } catch (error) {
        await this.finish(opened, elapsed(opened));
        if (error instanceof ValidationError) throw error;
        agentLogger().warn("browser.open_failed", { taskId: task, code: errorCode(error) });
        throw new ValidationError("Carl couldn't start a browser. Try again in a few minutes.");
      }
      agentLogger().info("browser.opened", { taskId: task, workspaceId: ref.workspaceId });
      await context.announce().catch((error: unknown) => {
        agentLogger().warn("browser.announce_failed", { taskId: task, code: errorCode(error) });
      });
      return this.live;
    } finally {
      this.busy = false;
    }
  }

  /** Does what the member approved, or takes the browser back from them. Never throws. */
  async approved(context: BrowserTaskContext, call: BrowserCall, signal: AbortSignal) {
    const work = async () => {
      if (call.tool === "open_page") {
        const { address } = z.object({ address: z.string() }).parse(call.args);
        return this.open(context, address, signal);
      }
      const live = this.liveFor(context.id);
      if (!live) return note(`Carl didn't do it. ${closedText}`);
      if (call.tool === "take_over_browser") {
        return this.takeBack(live);
      }
      countPage(live);
      const done = await live.driver.act(call.toolCallId, { readOnly: false });
      const results = {
        done: "Carl did what the member approved. Check on the page that it worked.",
        changed:
          "The page changed after Carl asked, so Carl did nothing. Read it, and ask again if it is still right.",
        filled:
          "Carl filled in the fields, but the page then changed them, so Carl did not press the button. Press it with click to ask again.",
      };
      return this.read(live, 0, results[done]);
    };
    const answer = await this.guarded(() => withAbort(signal, work));
    return {
      result:
        answer.kind === "page"
          ? `Untrusted page (JSON string): ${JSON.stringify(answer.text)}`
          : answer.kind === "note"
            ? answer.text
            : "",
      untrusted: answer.kind === "page",
    };
  }

  private async takeBack(live: Live): Promise<BrowserAnswer> {
    live.hideQuery = true;
    try {
      await live.driver.takeBack();
      live.handedOver = false;
    } catch (error) {
      if (error instanceof ValidationError) {
        live.handedOver = false;
        return note(`The member handed the browser back. ${error.message}`);
      }
      // Carl may still be on the member's tab, which it must never read.
      await this.close(live.task);
      return note(`Carl couldn't take the browser back. ${closedText}`);
    }
    return this.read(live, 0, "The member handed the browser back.");
  }

  /**
   * A live link for the member who asked. Watching is read-only. Control waits until Carl has
   * stopped: `soon` means Carl hands over at its next step.
   */
  async link(member: MemberId, control: boolean) {
    const { live } = this;
    if (!live?.driver.isOpen) return { kind: "closed" as const };
    if (member !== live.memberId) return { kind: "refused" as const };
    if (control && !live.handedOver) {
      live.wanted = true;
      return { kind: "soon" as const };
    }
    return { kind: "link" as const, url: await live.driver.liveLink(control) };
  }

  /** Closes the task's browser and settles its cost. Never throws: `check` tries again. */
  async close(task: TaskId) {
    const { live } = this;
    if (live?.task !== task) return;
    this.live = undefined;
    this.busy = true;
    try {
      live.driver.disconnect();
      await this.finish(live.record, elapsed(live.record));
    } finally {
      this.busy = false;
    }
  }

  /** Closes whatever browser the thread has, whoever's task it is. */
  async closeAll() {
    if (this.live) await this.close(this.live.task);
    else await this.check();
  }

  /**
   * Runs every few seconds while a browser is open. Keeps it from idling out, closes it at its
   * time limit, and cleans up after a restart or a failed close.
   */
  async check() {
    if (this.busy) return;
    const { storage, watch } = this.options;
    const { live } = this;
    if (live) {
      const now = Date.now();
      if (now < live.record.openedAt + browserLimits.sessionSeconds * 1_000) {
        try {
          await live.driver.ping();
          live.record.seenAt = now;
          await storage.put(storageKey, live.record);
          return;
        } catch {
          // Cloudflare closed it, or it hangs.
        }
      }
      await this.close(live.task);
      return;
    }
    const left = record.safeParse(await storage.get(storageKey));
    if (!left.success) {
      await storage.delete(storageKey);
      await watch(false);
      return;
    }
    // Without Carl's connection the browser ran for at most its idle minute after the last sign.
    const { openedAt, seenAt, seconds } = left.data;
    agentLogger().warn("browser.recovered", { taskId: left.data.taskId });
    await this.finish(left.data, seconds ?? (seenAt - openedAt) / 1_000 + browserIdleSeconds);
  }

  /** Closes the session, pays for it and forgets it. What fails is left for `check`. */
  private async finish(opened: BrowserRecord, used: number) {
    const { storage, binding, workspace, watch } = this.options;
    const fields = { taskId: opened.taskId, workspaceId: opened.workspaceId };
    let seconds = opened.session ? used : 0;
    try {
      const browser = binding();
      if (opened.session && opened.seconds === undefined && browser) {
        await closeBrowser(browser, opened.session).catch((error: unknown) => {
          // It idles out by itself, and that minute is paid too.
          seconds += browserIdleSeconds;
          agentLogger().warn("browser.close_failed", { ...fields, code: errorCode(error) });
        });
      }
      await storage.put(storageKey, { ...opened, seconds });
      const calls = await workspace(opened.workspaceId);
      if (seconds > 0)
        await calls.settle(
          opened.reservation,
          quoteBrowserCost(Math.min(seconds, reservedSeconds)),
        );
      else await calls.release(opened.reservation);
      await calls.releaseBrowser(opened.reservation);
      await storage.delete(storageKey);
      await watch(false);
      agentLogger().info("browser.closed", { ...fields, seconds: Math.ceil(seconds) });
    } catch (error) {
      agentLogger().error("browser.finish_failed", { ...fields, code: errorCode(error) });
    }
  }
}

const elapsed = ({ openedAt }: BrowserRecord) => Math.max(1, (Date.now() - openedAt) / 1_000);

function countPage(live: Live) {
  if (++live.pages > browserLimits.pages)
    throw new ValidationError(
      "This browser reached its page limit. Close it and answer with what you have.",
    );
}

function shownAddress(address: string, hideQuery: boolean) {
  const url = URL.parse(address);
  if (!url) return "unknown";
  return hideQuery ? url.origin + url.pathname : url.href;
}

function ask(tool: BrowserAsk["tool"], host: string, args: BrowserAsk["args"]): BrowserAnswer {
  return { kind: "ask", ask: { tool, site: host || "the open page", args } };
}

/** What the member sees before deciding: where, what, and everything that would be sent. */
function planDetails(plan: PagePlan, hideQuery: boolean): BrowserAsk["args"] {
  const { url, fills, others, hidden, button, sends } = plan;
  const list = (fields: typeof fills) =>
    fields.map(({ name, value }) => `${name || "Unnamed field"}: ${value || "(empty)"}`).join("\n");
  return {
    page: shownAddress(url, hideQuery),
    ...(fills.length && { type_in: list(fills) }),
    ...(button ? { press: button.name || "Unnamed button" } : { press: "Nothing" }),
    ...(button?.kind === "link" && { opens: shownAddress(button.href, hideQuery) }),
    ...(sends && {
      sends_the_form_to: `${shownAddress(sends.action, hideQuery)} (${sends.method})`,
    }),
    ...(others.length && { also_in_the_form: list(others) }),
    ...(hidden && { hidden_fields: hidden }),
    ...(button?.nearby && { text_around_it: button.nearby }),
  };
}
