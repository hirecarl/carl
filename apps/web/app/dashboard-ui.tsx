import { Trash2, X } from "lucide-react";
import { Fragment, useState } from "react";
import type { ReactNode } from "react";
import { Form, Link, useActionData } from "react-router";
import { dashboardLink } from "./dashboard-link.js";

interface Children {
  readonly children: ReactNode;
}
interface Team {
  readonly team: string | undefined;
}

export function PageTitle({
  title,
  logo,
  children,
}: Children & { readonly title: string; readonly logo?: ReactNode }) {
  return (
    <header className="page-title">
      <title>{`${title} | Carl`}</title>
      {logo}
      <div>
        <h1>{title}</h1>
        <p>{children}</p>
      </div>
    </header>
  );
}

/** A message about the page itself. What a form did goes in a `Toast`. */
export function Notice({ children }: Children) {
  return children ? (
    <p className="alert" role="status">
      {children}
    </p>
  ) : null;
}

/** What the last submitted form did, in view wherever the page is scrolled to. */
export function Toast({
  result,
}: {
  readonly result: { readonly notice?: string | undefined } | undefined;
}) {
  const [dismissed, setDismissed] = useState<typeof result>();
  return (
    <div className="toast-area" role="status">
      {result?.notice && result !== dismissed && (
        <div className="toast">
          <p>{result.notice}</p>
          <button
            type="button"
            onClick={() => {
              setDismissed(result);
            }}
          >
            <X size={16} aria-hidden="true" />
            <span className="sr-only">Dismiss</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function Panel({
  id,
  title,
  help,
  aside,
  children,
}: Children & {
  readonly id: string;
  readonly title: string;
  readonly help?: ReactNode;
  readonly aside?: ReactNode;
}) {
  return (
    <section className="panel" aria-labelledby={`${id}-title`} id={id}>
      <div className="panel-head">
        <div>
          <h2 id={`${id}-title`}>{title}</h2>
          {help && <p className="fine">{help}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** One row of a settings panel. */
export function Setting({
  id,
  label,
  help,
  status,
  children,
}: Children & {
  readonly id: string;
  readonly label: string;
  readonly help?: string;
  readonly status?: ReactNode;
}) {
  return (
    <section className="setting" aria-labelledby={id}>
      <div className="setting-about">
        <h2 id={id}>{label}</h2>
        {help && <p className="fine">{help}</p>}
        {status}
      </div>
      <div className="setting-controls">{children}</div>
    </section>
  );
}

export function Badge({
  tone = "",
  children,
}: Children & { readonly tone?: "" | "ok" | "warn" | "danger" }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

/** How much of a limit is used. The numbers it draws are always written beside it. */
export function Meter({
  label,
  value,
  max,
  remaining = false,
}: {
  readonly label: string;
  readonly value: number;
  readonly max: number;
  /** The bar shows what is left, so a full one is good. */
  readonly remaining?: boolean;
}) {
  const share = max > 0 ? Math.min(1, value / max) : 0;
  const used = remaining ? 1 - share : share;
  const percent = `${String(Math.round(share * 100))}%`;
  return (
    <svg
      className="meter"
      role="img"
      aria-label={`${label}: ${percent}`}
      data-level={used >= 1 ? "danger" : used >= 0.8 ? "warn" : undefined}
    >
      <rect width="100%" height="8" />
      <rect className="fill" width={percent} height="8" rx="4" />
    </svg>
  );
}

export function Empty({ children }: Children) {
  return (
    <div className="empty">
      <img src="/assets/brand/carl-mark-v1.png" width="40" height="40" alt="" />
      <p>{children}</p>
    </div>
  );
}

export const askAdmin = "Ask a Slack workspace admin to change this setting.";

export function TeamField({ team }: Team) {
  return <input type="hidden" name="team" value={team ?? ""} />;
}

/**
 * Posts without leaving the page. Its save button stays quiet until something is edited, and
 * `once` empties the fields afterwards, for keys and other values that are never shown again.
 */
export function SettingsForm({
  team,
  kind,
  once = false,
  className = "form",
  upload = false,
  children,
}: Children &
  Team & {
    readonly kind?: string;
    readonly once?: boolean;
    readonly className?: string;
    /** The form sends a file. */
    readonly upload?: boolean;
  }) {
  const [changed, setChanged] = useState(false);
  // Each answer from the server starts the one-time fields again, empty.
  const result: unknown = useActionData();
  const [answered, setAnswered] = useState({ result, round: 0 });
  if (once && result !== answered.result) {
    setAnswered({ result, round: answered.round + 1 });
  }
  return (
    <Form
      method="post"
      {...(upload && { encType: "multipart/form-data" })}
      preventScrollReset
      className={className === "form" ? "form" : `form ${className}`}
      data-changed={changed}
      onChange={() => {
        setChanged(true);
      }}
      onSubmit={() => {
        setChanged(false);
      }}
    >
      <TeamField team={team} />
      {kind && <input type="hidden" name="kind" value={kind} />}
      <Fragment key={answered.round}>{children}</Fragment>
    </Form>
  );
}

export function SaveButton({ children = "Save" }: { readonly children?: ReactNode }) {
  return (
    <button type="submit" className="btn save">
      {children}
    </button>
  );
}

export function Confirm({ label, message }: { readonly label: string; readonly message: string }) {
  return (
    <details className="confirm">
      <summary className="linkbtn quiet">
        <Trash2 size={15} aria-hidden="true" />
        {label}
      </summary>
      <div className="confirm-box">
        <p>{message}</p>
        <button className="btn small danger" type="submit" name="confirm" value="yes">
          {label}
        </button>
      </div>
    </details>
  );
}

export function WorkspaceLink({
  to,
  team,
  className,
  children,
}: Children & {
  readonly to: string;
  readonly team?: string | undefined;
  readonly className?: string;
}) {
  return (
    <Link to={dashboardLink(to, team)} className={className}>
      {children}
    </Link>
  );
}
