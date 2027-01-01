import {
  Activity,
  Brain,
  CalendarClock,
  ChartColumn,
  Cpu,
  CreditCard,
  Gauge,
  Globe,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Plug,
  ScrollText,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Fragment, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import {
  Form,
  Link,
  Outlet,
  ScrollRestoration,
  isRouteErrorResponse,
  useLocation,
  useNavigation,
  useRouteError,
  useSubmit,
} from "react-router";
import { z } from "zod";
import { dashboardSession } from "../../src/dashboard-session.js";
import { servicesContext } from "../context.js";
import { dashboardLink } from "../dashboard-link.js";
import { REPO_URL, SUPPORT_EMAIL } from "../site.js";
import stylesheet from "../styles.css?url";
import type { Route } from "./+types/app-layout.js";

const carlMark = "/assets/brand/carl-mark-v1.png";

export const links = () => [
  { rel: "stylesheet", href: stylesheet },
  { rel: "icon", href: "/assets/brand/favicon-v1.ico", sizes: "16x16 32x32 48x48" },
  { rel: "icon", href: carlMark, type: "image/png", sizes: "64x64" },
  { rel: "apple-touch-icon", href: "/assets/brand/apple-touch-icon-v1.png", sizes: "180x180" },
];

export async function loader({ request, context }: Route.LoaderArgs) {
  const scope = await dashboardSession(request, context.get(servicesContext)());
  if (scope instanceof Response) return scope;
  return {
    team: scope.chosen?.teamId,
    workspaces: scope.workspaces.map(({ teamId, teamName }) => ({
      id: teamId,
      name: teamName ?? teamId,
    })),
  };
}

const groups = [
  { label: "", pages: [["Overview", "/app", LayoutDashboard]] },
  {
    label: "Work",
    pages: [
      ["Activity", "/app/activity", Activity],
      ["Connections", "/app/connections", Plug],
      ["Scheduled tasks", "/app/schedules", CalendarClock],
      ["Skills", "/app/skills", Sparkles],
      ["Memory", "/app/memory", Brain],
      ["Pages", "/app/pages", Globe],
    ],
  },
  {
    label: "Settings",
    pages: [
      ["Instructions", "/app/instructions", ScrollText],
      ["Model and keys", "/app/model", Cpu],
      ["Spend limits", "/app/limits", Gauge],
      ["API", "/app/api", KeyRound],
    ],
  },
  {
    label: "Account",
    pages: [
      ["Usage", "/app/usage", ChartColumn],
      ["Billing", "/app/billing", CreditCard],
      ["Delete data", "/app/delete", Trash2],
    ],
  },
] as const;

const picked = z.object({ value: z.string() });

type NavigationData = Route.ComponentProps["loaderData"];

function Navigation({ team, workspaces }: NavigationData) {
  const { pathname } = useLocation();
  const submit = useSubmit();
  const pickerPath =
    ["/app/connections", "/app/skills"].find((page) => pathname.startsWith(`${page}/`)) ?? pathname;
  return (
    <div className="sidebar-menu">
      {workspaces.length > 1 && (
        <Form action={pickerPath} className="picker">
          <select
            key={team}
            className="field"
            name="team"
            aria-label="Slack workspace"
            defaultValue={team}
            onChange={(event) => {
              const { value } = picked.parse(event.currentTarget);
              void submit({ team: value }, { action: pickerPath });
            }}
          >
            {workspaces.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <noscript>
            <button className="btn" type="submit">
              Switch
            </button>
          </noscript>
        </Form>
      )}
      <nav className="nav" aria-label="Dashboard">
        {groups.map(({ label, pages }) => (
          <div key={label} className="nav-group">
            {label && <p className="nav-label">{label}</p>}
            {pages.map(([name, path, Icon]) => {
              const current =
                pathname === path || (path !== "/app" && pathname.startsWith(`${path}/`));
              return (
                <Link
                  to={dashboardLink(path, team)}
                  key={path}
                  aria-current={current ? "page" : undefined}
                >
                  <Icon size={17} aria-hidden="true" />
                  {name}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <form method="post" action="/app/sign-out" className="sidebar-foot">
        <button className="sign-out" type="submit">
          <LogOut size={17} aria-hidden="true" />
          Sign out
        </button>
      </form>
    </div>
  );
}

// The project's types leave out the DOM, so name the one method used.
interface Focusable extends HTMLElement {
  focus(options: { readonly preventScroll: boolean }): void;
}

/** Links change the page without a reload, so move keyboard and screen reader focus to it. */
function useFocusOnNavigate() {
  const { pathname } = useLocation();
  const main = useRef<Focusable>(null);
  const previous = useRef(pathname);
  useEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    main.current?.focus({ preventScroll: true });
  }, [pathname]);
  return main;
}

function Chrome({
  children,
  navigation,
}: {
  readonly children: ReactNode;
  readonly navigation?: NavigationData;
}) {
  const main = useFocusOnNavigate();
  const { pathname } = useLocation();
  const { state } = useNavigation();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <div className="progress" data-busy={state !== "idle"} />
      <div className="frame">
        <aside className="sidebar" aria-label="Carl">
          <Link className="logo" to={dashboardLink("/app", navigation?.team)}>
            <img src={carlMark} width="28" height="28" alt="" />
            Carl
          </Link>
          {navigation && (
            <>
              <Navigation {...navigation} />
              <details className="mobile-menu" key={pathname}>
                <summary>
                  <Menu size={20} aria-hidden="true" />
                  Menu
                </summary>
                <Navigation {...navigation} />
              </details>
            </>
          )}
        </aside>
        <div className="body">
          <main id="main" tabIndex={-1} ref={main}>
            {children}
          </main>
          <footer className="site-footer">
            <nav aria-label="Site">
              <a href="/privacy">Privacy</a>
              <a href="/terms">Terms</a>
              <a href="/support">Support</a>
              <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
              <a href={REPO_URL}>Source on GitHub</a>
            </nav>
          </footer>
        </div>
      </div>
      <ScrollRestoration />
    </>
  );
}

export default function AppLayout({ loaderData }: Route.ComponentProps) {
  return (
    <Chrome navigation={loaderData}>
      {/* Forms keep their own state, so another workspace starts them afresh. */}
      <Fragment key={loaderData.team}>
        <Outlet />
      </Fragment>
    </Chrome>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const title =
    isRouteErrorResponse(error) && error.status === 404
      ? "Page not found"
      : "Could not load this page";
  return (
    <Chrome>
      <title>{`${title} | Carl`}</title>
      <section className="panel empty">
        <img src={carlMark} width="56" height="56" alt="" />
        <h1>{title}</h1>
        <p>Try again in a moment.</p>
        <a className="btn" href="/app">
          Back to Overview
        </a>
      </section>
    </Chrome>
  );
}
