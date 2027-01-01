import { ConfigError } from "@carl/core";
import { convertManifestCode, githubAppRegistration, githubInstallUrl } from "@carl/github";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { html } from "hono/html";
import { z } from "zod";
import hostedManifest from "../slack-manifest.json";
import slackManifest from "../slack-manifest.selfhost.json";
import { setupCookies } from "./setup-cookies.js";
import { configStatusCard, statusCard } from "./setup-status-card.js";
import { agentLogger, errorCode } from "./wiring/config.js";
import { selfHostSetup } from "./wiring/setup.js";

interface SetupEnv {
  Bindings: Env;
  Variables: {
    setup: NonNullable<ReturnType<typeof selfHostSetup>> & { origin: string };
  };
}

const callback = z.object({
  code: z.tuple([
    z
      .string()
      .max(200)
      .regex(/^[\w-]+$/),
  ]),
  state: z.tuple([z.string().max(128)]),
});

export const setup = new Hono<SetupEnv>();

const prepare: MiddlewareHandler<SetupEnv> = async (context, next) => {
  context.header("Cache-Control", "no-store");
  context.header(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
  );
  context.header("Referrer-Policy", "no-referrer");
  const services = selfHostSetup(context.env);
  if (!services) return context.notFound();
  const url = new URL(context.req.url);
  // Local tunnels may terminate HTTPS before forwarding the request to Wrangler.
  url.protocol = "https:";
  context.set("setup", { ...services, origin: url.origin });
  await next();
};

setup.use("/setup/*", prepare);
setup.use("/github/new", prepare);
setup.use("/github/created", prepare);
setup.use("/github/secrets.json", prepare);
setup.onError((error, context) => {
  agentLogger().error("setup.request.failed", { code: errorCode(error) });
  if (context.req.path === "/setup" && error instanceof ConfigError && error.keys.length) {
    return context.html(page("Setup unavailable", configStatusCard(error.keys)), 503);
  }
  return context.html(
    page(
      "Setup unavailable",
      html`<section class="card">
        <p>Return to <a href="/setup">setup</a> and try again.</p>
      </section>`,
    ),
    503,
  );
});

export function page(title: string, body: ReturnType<typeof html>) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Carl</title>
        <link rel="stylesheet" href="/setup.css" />
      </head>
      <body>
        <main>
          <div class="brand">
            <img src="/brand/carl.png" alt="" width="56" height="56" />
            <h1>${title}</h1>
          </div>
          ${body}
        </main>
      </body>
    </html>`;
}

function githubRecoveryPage(settingsUrl = "https://github.com/settings/apps") {
  return page(
    "GitHub App setup could not finish",
    html`<section class="card">
      <p>The GitHub setup code is single-use. Refreshing this page won't finish setup.</p>
      <p>
        Open <a href="${settingsUrl}">GitHub App settings</a>. For an organization-owned app, open
        GitHub Apps in the organization's settings.
      </p>
      <p>
        If you want to start over, delete the app if GitHub created it, then return to
        <a href="/setup">setup</a>.
      </p>
      <p>To keep the app, generate a new private key in its settings and convert it to PKCS#8.</p>
      <pre><code>openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem</code></pre>
      <p>
        In your Worker's <strong>Settings → Variables and Secrets</strong>, add the app ID as
        <code>GITHUB_APP_ID</code>, the app slug as <code>GITHUB_APP_SLUG</code>, and the contents
        of <code>key-pkcs8.pem</code> as <code>GITHUB_APP_PRIVATE_KEY</code>.
      </p>
      <p>
        For event schedules, open <strong>Webhook</strong> in your GitHub App settings. Turn on
        <strong>Active</strong> and set a new webhook secret. Under
        <strong>Permissions &amp; events</strong>, subscribe to <strong>Issues</strong> and
        <strong>Pull requests</strong> and save. Set the same secret as
        <code>GITHUB_WEBHOOK_SECRET</code> on the agent Worker.
      </p>
    </section>`,
  );
}

setup.get("/setup", async (context) => {
  if (context.req.raw.method === "HEAD") return context.body(null, 200);
  const { githubConfigured, origin, sandboxAvailable, status } = context.var.setup;
  const checks = await status();
  const suggestedName = `carl-${crypto.randomUUID().slice(0, 4)}`;
  return context.html(
    page(
      "Set up Carl",
      html`
        ${statusCard(checks)}
        <section class="card">
          <h2>Slack</h2>
          <p>Paste these request URLs into your Slack app settings.</p>
          <dl>
            <dt>Event Subscriptions</dt>
            <dd><code>${origin}/slack/events</code></dd>
            <dt>Interactivity &amp; Shortcuts</dt>
            <dd><code>${origin}/slack/interactivity</code></dd>
          </dl>
          <p>
            You can also paste the
            <a href="/setup/slack-manifest.json">prefilled Slack manifest</a> into your app's
            manifest editor.
          </p>
        </section>
        <section class="card">
          <h2>GitHub</h2>
          <p class="status">
            <span
              >GitHub App:
              <strong>${githubConfigured ? "Configured" : "Not configured"}</strong></span
            >
            <span
              >Coding sandbox:
              <strong>${sandboxAvailable ? "Available" : "Unavailable"}</strong></span
            >
          </p>
          ${
            githubConfigured
              ? ""
              : html`
                  <form method="get" action="/github/new">
                    <p>
                      <label
                        >GitHub App name
                        <input name="name" value="${suggestedName}" required maxlength="34"
                      /></label>
                    </p>
                    <p>
                      <label
                        >GitHub organization (optional) <input name="org" maxlength="39"
                      /></label>
                    </p>
                    <button type="submit">Create GitHub App</button>
                  </form>
                `
          }
        </section>
      `,
    ),
  );
});

setup.get("/setup/slack-manifest.json", (context) => {
  const { origin } = context.var.setup;
  const { settings } = slackManifest;
  const { event_subscriptions, interactivity } = hostedManifest.settings;
  return context.json({
    ...slackManifest,
    settings: {
      ...settings,
      event_subscriptions: {
        ...event_subscriptions,
        request_url: `${origin}/slack/events`,
      },
      interactivity: { ...interactivity, request_url: `${origin}/slack/interactivity` },
    },
  });
});

setup.get("/github/new", async (context) => {
  const { githubConfigured, origin, signingSecret } = context.var.setup;
  if (githubConfigured) {
    return context.html(
      page(
        "GitHub App already configured",
        html`<section class="card">
          <p><a href="/setup">Back to setup</a></p>
        </section>`,
      ),
    );
  }
  const org = context.req.query("org");
  const name = context.req.query("name") ?? `carl-${crypto.randomUUID().slice(0, 4)}`;
  const registration = githubAppRegistration(origin, { name, ...(org ? { org } : {}) });
  if (!registration) return context.text("Enter a valid app name and GitHub organization.", 400);
  if (context.req.raw.method === "HEAD") return context.body(null, 200);
  const state = await setupCookies(context, signingSecret, origin).createState();
  return context.html(
    page(
      "Create a GitHub App",
      html`
        <section class="card">
          <p>Review and register <strong>${registration.manifest.name}</strong> on GitHub.</p>
          <form method="post" action="${registration.action}?state=${state}">
            <input type="hidden" name="manifest" value="${JSON.stringify(registration.manifest)}" />
            <button type="submit">Continue to GitHub</button>
          </form>
        </section>
      `,
    ),
  );
});

setup.get("/github/created", async (context) => {
  const { githubConfigured, origin, signingSecret } = context.var.setup;
  if (githubConfigured) return context.text("GitHub App already configured.", 409);
  if (context.req.raw.method === "HEAD") return context.body(null, 200);
  const cookies = setupCookies(context, signingSecret, origin);
  const query = callback.safeParse(context.req.queries());
  if (!query.success || !(await cookies.verifyState(query.data.state[0]))) {
    return context.html(
      page(
        "GitHub setup expired or invalid",
        html`<section class="card">
          <p>Start again from <a href="/setup">setup</a>.</p>
        </section>`,
      ),
      400,
    );
  }
  const registration = await convertManifestCode(query.data.code[0]).catch((error: unknown) => {
    agentLogger().error("setup.github.failed", { code: errorCode(error) });
  });
  if (!registration) return context.html(githubRecoveryPage(), 502);
  const { secrets, appUrl, settingsUrl } = registration;
  if (!(await cookies.sealSecrets(secrets))) {
    agentLogger().error("setup.github.failed", { code: "secrets_too_large" });
    return context.html(githubRecoveryPage(settingsUrl), 502);
  }
  const slug = secrets.GITHUB_APP_SLUG;
  return context.html(
    page(
      "GitHub App created",
      html`
        <section class="card">
          <p>App <a href="${appUrl}">${slug}</a> (ID ${secrets.GITHUB_APP_ID})</p>
          <ol>
            <li><a href="/github/secrets.json">Download secrets file</a> within 10 minutes.</li>
            <li>
              From the repository root, run
              <code>npx wrangler secret bulk carl-github-secrets.json</code>. If you renamed your
              Worker, add <code>--name &lt;worker&gt;</code>. You can also add the three values as
              secrets in your Worker's <strong>Settings → Variables and Secrets</strong>.
            </li>
            <li>Delete the downloaded secrets file after saving the secrets.</li>
            <li>
              <a href="${githubInstallUrl(slug)}">Install the app</a> on the repositories Carl may
              work on.
            </li>
            <li>
              Upload <a href="/brand/carl.png">Carl's icon</a> as the logo in
              <a href="${settingsUrl}">GitHub App settings</a>.
            </li>
          </ol>
        </section>
      `,
    ),
  );
});

setup.get("/github/secrets.json", async (context) => {
  if (context.req.raw.method === "HEAD") return context.body(null, 200);
  const { signingSecret, origin } = context.var.setup;
  const secrets = await setupCookies(context, signingSecret, origin).takeSecrets();
  if (!secrets) return context.text("This download expired or has already been used.", 404);
  context.header("Content-Disposition", 'attachment; filename="carl-github-secrets.json"');
  context.header("X-Content-Type-Options", "nosniff");
  return context.json(secrets);
});
