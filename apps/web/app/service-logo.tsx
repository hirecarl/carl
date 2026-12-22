import type { McpPreset } from "@carl/core";

/** Each service's logo. Every preset has one; a custom server gets a lettered tile. */
const logos: Readonly<Record<McpPreset, string>> = {
  linear: "/assets/logos/linear.svg",
  tavily: "/assets/logos/tavily.svg",
  github: "/assets/logos/github.svg",
  notion: "/assets/logos/notion.svg",
  stripe: "/assets/logos/stripe.svg",
  atlassian: "/assets/logos/atlassian.svg",
  sentry: "/assets/logos/sentry.svg",
  posthog: "/assets/logos/posthog.svg",
  granola: "/assets/logos/granola.png",
  intercom: "/assets/logos/intercom.svg",
  hubspot: "/assets/logos/hubspot.svg",
  asana: "/assets/logos/asana.svg",
  gmail: "/assets/logos/gmail.svg",
  "google-calendar": "/assets/logos/google-calendar.svg",
  "google-drive": "/assets/logos/google-drive.svg",
  clickup: "/assets/logos/clickup.svg",
  airtable: "/assets/logos/airtable.svg",
  vercel: "/assets/logos/vercel.svg",
  mixpanel: "/assets/logos/mixpanel.svg",
  supabase: "/assets/logos/supabase.svg",
  neon: "/assets/logos/neon.svg",
  miro: "/assets/logos/miro.svg",
  todoist: "/assets/logos/todoist.svg",
  calendly: "/assets/logos/calendly.svg",
  cloudflare: "/assets/logos/cloudflare.svg",
  gitlab: "/assets/logos/gitlab.svg",
  "coda-docs": "/assets/logos/coda-docs.svg",
  "incident-io": "/assets/logos/incident-io.png",
  "plain-support": "/assets/logos/plain-support.svg",
  "apollo-io": "/assets/logos/apollo-io.png",
  klaviyo: "/assets/logos/klaviyo.png",
  "hex-tech": "/assets/logos/hex-tech.svg",
  "make-com": "/assets/logos/make.svg",
  framer: "/assets/logos/framer.svg",
  "monday-com": "/assets/logos/monday-com.png",
  attio: "/assets/logos/attio.png",
  amplitude: "/assets/logos/amplitude.png",
  "close-crm": "/assets/logos/close-crm.png",
  pipedrive: "/assets/logos/pipedrive.png",
  fireflies: "/assets/logos/fireflies.png",
};

export function ServiceLogo({
  preset,
  name,
}: {
  readonly preset: McpPreset | null | undefined;
  readonly name: string;
}) {
  const src = preset ? logos[preset] : undefined;
  return src ? (
    <img className="service-logo" src={src} width="36" height="36" alt="" />
  ) : (
    <span className="service-logo lettered" aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}
