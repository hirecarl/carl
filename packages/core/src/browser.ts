import { z } from "zod";
import { ValidationError } from "./errors.js";
import { checkOutboundUrl } from "./mcp/outbound.js";

/** Limits of one task's browser (ADR 0054). */
export const browserLimits = {
  /** From opening the browser until Carl closes it, waiting included. */
  sessionSeconds: 20 * 60,
  /** How long an approval or a take-over may take. */
  waitMinutes: 10,
  steps: 40,
  pages: 25,
  screenshots: 3,
  fields: 20,
  /** Open browsers per workspace. */
  perWorkspace: 2,
};

/** What a member decides: Carl's three actions on a page, and a take-over. */
export const browserCallName = z.enum([
  "open_page",
  "click_on_page",
  "fill_in_page",
  "take_over_browser",
]);

export const browserAction = z.object({
  action: z.enum(["read", "open", "click", "fill", "screenshot", "back", "hand_over", "close"]),
  url: z.string().max(2_000).optional().describe("For open."),
  ref: z
    .int()
    .positive()
    .optional()
    .describe("For click: a number from the page. For fill: the button to press afterwards."),
  fields: z
    .array(z.object({ ref: z.int().positive(), value: z.string().max(2_000) }))
    .max(browserLimits.fields)
    .optional()
    .describe("For fill. Use true or false for a checkbox."),
  offset: z.int().nonnegative().optional().describe("For read: where to continue."),
  reason: z.string().max(300).optional().describe("For hand_over: what the member should do."),
});
export type BrowserAction = z.output<typeof browserAction>;

export interface BrowserRequest {
  readonly action: BrowserAction;
  readonly toolCallId: string;
  /** The task has read outside content, so an address the model writes could carry data away. */
  readonly readUntrusted: boolean;
}

/** An action a member decides before Carl does it. */
export interface BrowserAsk {
  readonly tool: z.output<typeof browserCallName>;
  readonly site: string;
  readonly args: Readonly<Record<string, z.core.util.JSONType>>;
}

/** `page` is text from the site, `note` is Carl's own. */
export type BrowserAnswer =
  | { readonly kind: "page"; readonly text: string }
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "screenshot"; readonly bytes: Uint8Array }
  | { readonly kind: "ask"; readonly ask: BrowserAsk };

/** One task's cloud browser. Throws a spend limit when the workspace can't pay for it. */
export interface TaskBrowser {
  isOpen(): boolean;
  run(request: BrowserRequest, signal: AbortSignal): Promise<BrowserAnswer>;
}

/** The URL if it is a public HTTPS address on the usual port, and undefined otherwise. */
export function publicPage(input: string): URL | undefined {
  try {
    const url = checkOutboundUrl(input, { allowPrivate: false });
    return url.port ? undefined : url;
  } catch (error) {
    if (error instanceof ValidationError) return undefined;
    throw error;
  }
}

const site = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Whether the member's own message holds this address: the exact page, or the site's front page. */
export function memberNamed(url: URL, request: string): boolean {
  const path = (value: URL) => value.pathname.replace(/\/$/, "") + value.search;
  for (const [match] of request.matchAll(/(?:https?:\/\/)?(?:[a-z\d-]+\.)+[a-z]{2,}[^\s<>|"]*/gi)) {
    const text = match.replace(/[.,;:!?)]+$/, "");
    const named = URL.parse(/^https?:/i.test(text) ? text : `https://${text}`);
    if (!named || site(named.host) !== site(url.host)) continue;
    if (!path(url) || path(named) === path(url)) return true;
  }
  return false;
}

const consequences =
  /\b(?:accept|activate|add to (?:bag|basket|cart)|approve|authori[sz]e|book|buy|cancel|checkout|check out|confirm|deactivate|delete|disable|donate|enable|install|invite|log ?out|order|pay|publish|purchase|remove|reset|revoke|send|sign ?out|submit|subscribe|transfer|unsubscribe|withdraw)\b/i;

/** Whether an address or a control's name says that following it changes something. */
export function soundsConsequential(text: string): boolean {
  let plain = text;
  try {
    plain = decodeURIComponent(text);
  } catch {
    // Not an encoded address: check it as it is.
  }
  return consequences.test(plain.replace(/[\W_]+/g, " "));
}

/** Whether the text holds a payment card number, by length and check digit. */
export function holdsCardNumber(text: string): boolean {
  for (const [match] of text.matchAll(/\d(?:[ -]?\d){12,18}/g)) {
    const digits = Array.from(match.replace(/\D/g, ""), Number).reverse();
    const sum = digits.reduce((total, digit, index) => {
      const value = index % 2 ? digit * 2 : digit;
      return total + (value > 9 ? value - 9 : value);
    }, 0);
    if (sum % 10 === 0) return true;
  }
  return false;
}
