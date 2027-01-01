import { DocPage } from "../site/doc-page.js";
import { pageMeta } from "../site/head.js";
import type { Route } from "./+types/privacy.js";
import {
  COMPANY_ADDRESS,
  COMPANY_NAME,
  SITE_URL,
  SUPPORT_URL,
  REPO_URL,
  SUPPORT_EMAIL,
} from "../site.js";

export const meta: Route.MetaFunction = () =>
  pageMeta({
    path: "/privacy",
    title: "privacy policy | carl",
    description: "What data the hosted Carl service handles, why, and how you can have it deleted.",
  });

const mail = <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>;

export default function Privacy() {
  return (
    <DocPage
      eyebrow="last updated 1 january 2027"
      title="privacy policy."
      lede="This policy explains what data the hosted Carl service handles, why, and how you can have it deleted."
    >
      <h2>Who we are</h2>
      <p>
        Carl is an open-source AI employee for Slack, operated by Shipper ({COMPANY_NAME},{" "}
        {COMPANY_ADDRESS}). In this policy, “we” means the operators of the hosted service and
        website at <a href={SITE_URL}>hirecarl.com</a>. For privacy questions or requests, email{" "}
        {mail}.
      </p>
      <p>
        If you run Carl yourself from the <a href={REPO_URL}>open-source code</a>, you control that
        deployment and its data, and this policy does not apply to it.
      </p>

      <h2>Data we handle</h2>
      <ul>
        <li>
          <strong>Your account.</strong> When you sign in with Slack we receive your name, email
          address, avatar and Slack workspace. We use them to create your account and organization.
        </li>
        <li>
          <strong>Workspace installation.</strong> When an admin adds Carl to Slack we store the
          workspace ID and the bot token Slack issues. Tokens and keys are stored encrypted.
        </li>
        <li>
          <strong>Messages Carl is asked to work on.</strong> When someone mentions Carl, messages
          him directly, or uses him in a channel he has been added to, Carl reads that conversation
          from Slack to answer. We don’t store message content after the task finishes. Carl reads
          the thread from Slack again on the next request. Carl keeps a 30-day list of when and
          where each member asked him for something, without the message text, and deletes the list
          on uninstall.
        </li>
        <li>
          <strong>Channel knowledge (only if the installer allows it).</strong> Carl can learn from
          public channels so he can answer questions about the team. Raw message text is held
          briefly for processing and deleted once processed. Anything not processed within 24 hours
          expires. Carl keeps short facts, channel summaries and links back to the original Slack
          messages. Any member can type <code>knowledge</code> to see recent facts and{" "}
          <code>forget &lt;ID&gt;</code> to remove one.
        </li>
        <li>
          <strong>Saved memories.</strong> Facts that people explicitly ask Carl to remember, or
          confirm when Carl asks. Nothing is saved silently.
        </li>
        <li>
          <strong>Schedules and settings.</strong> Scheduled tasks, tool connections and workspace
          settings that admins configure, including a brand kit (logo, colours, font and tone) if an
          admin saves one. Carl sends the kit to the code sandbox when he makes a file, and the
          colours and tone to the model provider when he makes a file or an image.
        </li>
        <li>
          <strong>Workspace activity log.</strong> Carl keeps up to 1,000 approval decisions and
          settings changes for up to 90 days. Entries record who acted, when, what changed, and a
          Slack thread link for approvals when available. Workspace admins can view these entries.
          Carl deletes them on uninstall.
        </li>
        <li>
          <strong>Files.</strong> Files Carl produces are posted to the Slack thread. Our copies
          expire after 7 days.
        </li>
        <li>
          <strong>Web pages.</strong> Pages you ask Carl to publish, with their images and recent
          versions. Your workspace can open them, or only you when they come from a private
          conversation or connection. Anyone with the link can open one only after you approve it in
          Slack. We delete a page 90 days after its last update, when you or an admin delete it, and
          on uninstall.
        </li>
        <li>
          <strong>Usage and billing.</strong> Credit purchases, balances and usage records such as
          model, token counts and cost. Usage records don’t contain your prompts or Carl’s replies.
          Card payments are handled by Stripe and we never see your full card number.
        </li>
        <li>
          <strong>Operational logs.</strong> Our logs never contain message text, prompts, keys or
          tokens.
        </li>
        <li>
          We use Google Analytics to understand how people find and use Carl. It uses cookies and
          sends usage data, such as pages visited and device type, to Google.
        </li>
      </ul>

      <h2>How we use data</h2>
      <p>
        We use this data only to provide Carl to the workspace that installed it: to answer
        requests, run scheduled tasks, bill for usage and keep the service secure. We don’t sell
        data, we don’t use it for advertising, and we never use Slack data to train AI models.
      </p>

      <h2>Service providers</h2>
      <p>We share data only with providers needed to run Carl:</p>
      <ul>
        <li>
          <strong>Slack</strong>, where Carl reads and posts messages.
        </li>
        <li>
          <strong>Cloudflare</strong>, which hosts the service and stores its data.
        </li>
        <li>
          <strong>Microsoft Azure OpenAI, Amazon Bedrock and Google’s Gemini API</strong>, the AI
          model providers that process the text of each request to generate Carl’s reply. They don’t
          use your data to train their models.
        </li>
        <li>
          <strong>Stripe</strong>, which processes payments.
        </li>
        <li>
          <strong>GitHub, Linear or Tavily</strong>, only if your workspace connects them, and only
          for the requests that use them.
        </li>
      </ul>

      <h2>Retention and deletion</h2>
      <p>
        When Carl is uninstalled from a workspace, or Slack revokes its token, we delete that
        workspace’s stored data, including channel knowledge, memories, schedules, settings and
        tokens, within 24 hours. We keep billing records as required for accounting. Workspace
        admins can also delete the workspace’s data themselves on the dashboard’s Delete data page,
        after a 24-hour wait in which any admin can cancel. To request a copy or deletion of your
        data at any other time, email {mail}.
      </p>

      <h2>Security</h2>
      <p>
        Data is encrypted in transit. Slack and third-party tokens are encrypted at rest. Access to
        each workspace’s data is limited to that workspace. To report a vulnerability, see our{" "}
        <a href="/security">security page</a>.
      </p>

      <h2>Children</h2>
      <p>Carl is a workplace tool and is not directed at children under 16.</p>

      <h2>Changes</h2>
      <p>
        We will update the date at the top of this page when this policy changes, and announce
        significant changes to workspace admins.
      </p>

      <h2>Contact</h2>
      <p>
        Email {mail} or open an issue on <a href={SUPPORT_URL}>GitHub</a>.
      </p>
    </DocPage>
  );
}
