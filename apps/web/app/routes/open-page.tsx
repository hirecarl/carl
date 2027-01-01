import { openPage, signInToPage } from "../../src/open-page.js";
import { servicesContext } from "../context.js";
import { DocPage } from "../site/doc-page.js";
import type { Route } from "./+types/open-page.js";

export const meta = () => [
  { title: "open a page | carl" },
  { name: "robots", content: "noindex" },
  { name: "referrer", content: "no-referrer" },
];

export function loader({ request, context }: Route.LoaderArgs) {
  return openPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return signInToPage(request, context.get(servicesContext)());
}

const texts = {
  "signed-out": {
    title: "sign in to open this page.",
    lede: "Carl made this page for a Slack workspace. Sign in with your account in that workspace.",
  },
  closed: {
    title: "you can’t open this page.",
    lede: "It may have been deleted, or its owner hasn’t shared it with you. If you signed in with another Slack workspace, sign in again and choose the one the link came from.",
  },
  missing: {
    title: "this link isn’t complete.",
    lede: "Ask the person who sent it for the whole link.",
  },
};

export default function OpenPage({ loaderData }: Route.ComponentProps) {
  const { state } = loaderData;
  return (
    <DocPage eyebrow="page" {...texts[state]}>
      {state !== "missing" && (
        <form method="post">
          <button className="btn btn-dark" type="submit">
            Sign in with Slack
          </button>
        </form>
      )}
    </DocPage>
  );
}
