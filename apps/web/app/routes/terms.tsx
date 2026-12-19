import { DocPage } from "../site/doc-page.js";
import { pageMeta } from "../site/head.js";
import type { Route } from "./+types/terms.js";
import {
  COMPANY_ADDRESS,
  COMPANY_NAME,
  PAYMENTS_ON_BEHALF_OF,
  SITE_URL,
  SUPPORT_URL,
  REPO_URL,
  SUPPORT_EMAIL,
} from "../site.js";

export const meta: Route.MetaFunction = () =>
  pageMeta({
    path: "/terms",
    title: "terms of service | carl",
    description: "The terms for using the hosted Carl service and this website.",
  });

const mail = <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>;

export default function Terms() {
  return (
    <DocPage
      eyebrow="last updated 9 december 2026"
      title="terms of service."
      lede="These terms cover the hosted Carl service and this website. Please read them before you add Carl to your Slack workspace."
    >
      <h2>1. Who we are</h2>
      <p>
        The hosted Carl service and website at <a href={SITE_URL}>hirecarl.com</a> (“the Service”)
        are operated by {COMPANY_NAME} (“Shipper”, “we”, “us”), {COMPANY_ADDRESS}. You can reach us
        at {mail}.
      </p>
      <p>
        By signing in, adding Carl to a Slack workspace, or buying credits, you agree to these
        terms. If you accept them for a company or other organization, you confirm that you can bind
        it, and “you” means that organization.
      </p>

      <h2>2. The open-source software</h2>
      <p>
        Carl’s code is published at <a href={REPO_URL}>github.com/hirecarl/carl</a> under an{" "}
        <a href={`${REPO_URL}/blob/main/LICENSE`}>open source licence</a>. If you run Carl yourself,
        your use of the code is governed by that licence, not by these terms, and you are
        responsible for your own deployment, keys and data. These terms apply only to the hosted
        Service we run.
      </p>

      <h2>3. Your account and workspace</h2>
      <ul>
        <li>
          You sign in with Slack. Keep access to your Slack account secure, as anyone with it can
          use your Carl account.
        </li>
        <li>
          Only a Slack workspace admin, or someone the workspace allows to install apps, may add
          Carl to a workspace. You are responsible for how people in your workspace use Carl.
        </li>
        <li>You must be at least 16 and use Carl for work or business purposes.</li>
        <li>
          Your use of Slack, GitHub and any other tool you connect is also subject to those
          services’ own terms.
        </li>
      </ul>

      <h2>4. Plan, credits and payment</h2>
      <ul>
        <li>
          Hosted Carl costs $39 a month per Slack workspace. The plan renews each month until you
          cancel.
        </li>
        <li>
          On Carl’s AI, the plan includes $39 of credits each month. Monthly credits reset at each
          billing date and don’t carry over. Each task is charged at what the AI model and coding
          server cost us, plus 20%, and the cost is shown on every task.
        </li>
        <li>
          If you use your own AI provider key, no monthly credits are added. Your provider bills you
          directly for model usage, and we add nothing on top.
        </li>
        <li>
          You can buy extra credits at any time. Bought credits don’t expire and are used after the
          monthly credits.
        </li>
        <li>
          Payments go through Stripe and are collected by {COMPANY_NAME} on behalf of{" "}
          {PAYMENTS_ON_BEHALF_OF}. Prices are in US dollars and may not include taxes, which are
          added where required.
        </li>
        <li>
          You can cancel at any time from the billing page. Cancelling stops the next renewal, and
          Carl keeps working until the end of the month you paid for. The plan fee isn’t refunded
          for part months, except where the law requires a refund or as stated in section 9.
        </li>
        <li>
          Carl stops working when your balance or a spend limit set by an admin is reached. You are
          responsible for all usage under your account up to your balance.
        </li>
        <li>
          Credits are not refundable and can’t be exchanged for cash, except where the law requires
          a refund or as stated in section 9.
        </li>
        <li>
          We may change prices for future purchases or usage. We will show any change on this site
          before it takes effect, and it won’t affect credits used before then.
        </li>
      </ul>

      <h2>5. Acceptable use</h2>
      <p>You must not use the Service to:</p>
      <ul>
        <li>
          break the law or infringe anyone’s rights, including privacy and intellectual property
          rights
        </li>
        <li>send spam, harass people, or create harmful, deceptive or abusive content</li>
        <li>build or spread malware, or attack, probe or overload any system, including ours</li>
        <li>access data, workspaces or accounts you aren’t allowed to access</li>
        <li>get around spend limits, billing, approvals or other safeguards</li>
        <li>resell or provide the hosted Service to others without our written permission</li>
        <li>break the rules of Slack, your AI model provider or any tool you connect to Carl</li>
      </ul>
      <p>
        Security research is welcome if you follow our <a href="/security">security policy</a>.
      </p>

      <h2>6. Your content</h2>
      <p>
        You keep all rights to the messages, files, code and other content you give Carl, and to
        what Carl produces for you. You give us permission to process that content only to run the
        Service for you, as described in the <a href="/privacy">privacy policy</a>. We never use
        your Slack data to train AI models.
      </p>
      <p>
        You are responsible for having the rights to the content and tools you connect, and for
        reviewing Carl’s work before you rely on it. Carl asks before writing to your tools and can
        never merge a pull request, but you decide what to approve.
      </p>

      <h2>7. AI output</h2>
      <p>
        Carl uses AI models, and their output can be wrong, incomplete or out of date. Check
        important results, especially code, figures and anything you send to others, before you use
        them. Carl is not a source of legal, medical, financial or other professional advice.
      </p>

      <h2>8. Disclaimers</h2>
      <p>
        The Service is provided “as is” and “as available”, without warranties of any kind, express
        or implied, including warranties of merchantability, fitness for a particular purpose and
        non-infringement, to the fullest extent the law allows. We don’t promise that the Service
        will be uninterrupted, error-free or available at any particular time, or that third-party
        services such as Slack or AI model providers will keep working with it.
      </p>

      <h2>9. Suspension and termination</h2>
      <ul>
        <li>
          You can stop using Carl at any time by uninstalling it from your Slack workspace.
          Uninstalling doesn’t cancel the plan: you cancel it from the billing page.
        </li>
        <li>
          We may suspend or end your access if you break these terms, don’t pay, or if we need to in
          order to protect the Service, other customers or the law. Where it is reasonable, we will
          tell you first and give you a chance to fix the problem.
        </li>
        <li>
          If we stop offering the hosted Service altogether, we will give at least 30 days’ notice
          and refund any unused credits.
        </li>
        <li>
          When Carl is uninstalled or your access ends, we delete your workspace’s data as described
          in the <a href="/privacy">privacy policy</a>. Sections 6 to 11 continue to apply after
          termination.
        </li>
      </ul>

      <h2>10. Limitation of liability</h2>
      <p>
        To the fullest extent the law allows, we are not liable for indirect, incidental, special,
        consequential or punitive damages, or for lost profits, revenue, data or goodwill, arising
        from your use of the Service. Our total liability for any claims about the Service is
        limited to the amount you paid us for the plan and credits in the 12 months before the claim
        arose. Nothing in these terms limits liability that can’t be limited by law, such as
        liability for fraud.
      </p>

      <h2>11. Governing law</h2>
      <p>
        These terms are governed by the laws of the State of Wyoming, United States, without regard
        to conflict-of-law rules. Disputes will be handled by the state or federal courts located in
        Wyoming, unless the law where you are based gives you the right to bring a claim elsewhere.
      </p>

      <h2>12. Changes to these terms</h2>
      <p>
        We may update these terms. We will change the date at the top of this page and tell
        workspace admins about significant changes before they take effect. If you keep using the
        Service after that, the new terms apply.
      </p>

      <h2>13. Contact</h2>
      <p>
        Questions about these terms? Email {mail} or open an issue on{" "}
        <a href={SUPPORT_URL}>GitHub</a>.
      </p>
    </DocPage>
  );
}
