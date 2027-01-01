import { pageSlug, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import { installed } from "../mcp/routes.js";
import { agentConfig, agentLogger, errorCode } from "../wiring/config.js";

/**
 * Pages hold HTML a model wrote, maybe from outside content. The sandbox gives each one an origin
 * of its own without scripts, and the policy lets it load nothing but what it holds (ADR 0057).
 */
const headers = {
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
};
const style =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}img,svg{max-width:100%}";

interface Shown {
  readonly title: string;
  /** Checked when the page was published. */
  readonly body: string;
  /** Opened without a member's link, so it says where it comes from. */
  readonly visitor: boolean;
}

async function document({ title, body, visitor }: Shown, status = 200) {
  const text = await html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <style>
          ${raw(style)}
        </style>
      </head>
      <body>
        ${raw(body)}
        ${
          visitor
            ? html`<hr />
                <p>
                  <small
                    >A member of a Slack workspace made this page with Carl and shared it.</small
                  >
                </p>`
            : ""
        }
      </body>
    </html>`;
  return new Response(text, { status, headers });
}

const notice = (title: string, text: string, status: number) =>
  document({ title, body: `<h1>${title}</h1><p>${text}</p>`, visitor: false }, status);
const notFound = () =>
  notice("Page not found", "It may have been deleted. Ask the person who sent you the link.", 404);

const pages = new Hono<{ Bindings: Env }>();

pages.get("/p/:workspace/:slug", async (context) => {
  const config = agentConfig(context.env);
  const workspace = workspaceId.safeParse(context.req.param("workspace"));
  const slug = pageSlug.safeParse(context.req.param("slug"));
  if (!workspace.success || !slug.success) return notFound();
  if (!(await installed(context.env, config, workspace.data))) return notFound();
  const agent = await getAgentByName(context.env.WORKSPACE_AGENT, workspace.data);
  const latest = context.req.query("latest") !== undefined;
  const page = await agent.openPage(slug.data, context.req.query("t"), latest);
  if (page) return document(page);
  // The same answer whether the page is private or doesn't exist, so a link can't be tested.
  if (config.CARL_MODE === "hosted" && config.CARL_WEB_URL)
    return Response.redirect(signInUrl(config.CARL_WEB_URL, workspace.data, slug.data), 302);
  return notice(
    "This page isn't public",
    "If you are a member of the Slack workspace, send Carl <code>pages</code> in a direct message and open it from there.",
    403,
  );
});
pages.notFound(notFound);
pages.onError((error) => {
  agentLogger().error("pages.request.failed", { code: errorCode(error) });
  return notice("Carl can't show this page now", "Try again in a moment.", 503);
});

/** Where the dashboard checks who is asking and sends them back with a short-lived link. */
function signInUrl(webUrl: string, workspace: WorkspaceId, slug: string) {
  const url = new URL("/open-page", webUrl);
  url.searchParams.set("team", workspace);
  url.searchParams.set("page", slug);
  return url.href;
}

/** The address for pages serves pages and nothing else, and no other address serves them. */
export const pagesHost: MiddlewareHandler<{ Bindings: Env }> = async (context, next) => {
  const pagesUrl = URL.parse(context.env.CARL_PAGES_URL);
  if (new URL(context.req.url).host !== pagesUrl?.host) return next();
  return pages.fetch(context.req.raw, context.env, context.executionCtx);
};
