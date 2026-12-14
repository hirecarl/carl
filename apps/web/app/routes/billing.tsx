import {
  CREDIT_PACKS,
  MAXIMUM_TOP_UP,
  MINIMUM_TOP_UP,
  PLAN_INCLUDED_CREDITS,
  PLAN_PRICE,
} from "@carl/config";
import { formatUsd, microUsd } from "@carl/core";
import type { MicroUsd } from "@carl/core";
import { useState } from "react";
import { billingCountries } from "../../src/billing-country.js";
import { balanceUsd } from "../../src/money-format.js";
import { appPage } from "../../src/page-data.js";
import { servicesContext } from "../context.js";
import type { Route } from "./+types/billing.js";
import { Badge, PageTitle, Panel, TeamField, WorkspaceLink } from "../dashboard-ui.js";
import { fullDay } from "../dates.js";

const wholeDollars = (amount: number) => formatUsd(microUsd(amount)).replace(/\.00$/, "");

/** A balance to the cent, rounded down; the exact amount shows on hover. */
function Balance({ amount }: { amount: MicroUsd }) {
  return <span title={formatUsd(amount)}>{balanceUsd(amount)}</span>;
}

const errors = new Map(
  Object.entries({
    "not-allowed": "You do not have permission for this action.",
    region: "Carl credits are not available in your region.",
    "plan-unavailable": "The plan cannot be started yet. Try again soon.",
    "plan-active": "This organization already has an active plan.",
    amount: `Enter a whole dollar amount from ${wholeDollars(MINIMUM_TOP_UP)} to ${wholeDollars(MAXIMUM_TOP_UP)}.`,
    "auto-top-up-card": "Buy a credit pack once to save a card, then turn on auto top-up.",
    "auto-top-up-invalid":
      "Use whole dollars. Each top-up must be at least the threshold, and the monthly limit at least one top-up.",
  }),
);

const stopReasons = {
  declined: "Auto top-up turned off because your card was declined.",
  needs_authentication: "Auto top-up turned off because your bank asked to confirm the payment.",
  card_unavailable: "Auto top-up turned off because your saved card can no longer be charged.",
  blocked_region: "Auto top-up turned off: Carl credits are not available in your billing region.",
  unconfirmed: "Auto top-up turned off because Stripe never confirmed the last charge.",
  payment_reversed: "Auto top-up turned off because a payment was refunded or disputed.",
};

const cardName = (brand: string | null) =>
  brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : "card";

export function loader({ request, context }: Route.LoaderArgs) {
  return appPage(request, context.get(servicesContext)());
}

const planBadge = {
  active: { label: "Active", tone: "ok" },
  inactive: { label: "Paused", tone: "danger" },
  none: { label: "Not started", tone: "" },
} as const;

type ActiveOrg = NonNullable<Route.ComponentProps["loaderData"]["active"]>;
type CreditProps = Pick<ActiveOrg, "autoTopUp" | "canInstall"> & {
  readonly team: string | undefined;
};

function Plan({
  plan,
  planAvailable,
  canInstall,
  ownKey,
  paying,
  team,
}: Pick<ActiveOrg, "plan" | "planAvailable" | "canInstall" | "ownKey"> & {
  /** Back from a paid Checkout whose webhook has not arrived: no second Start button. */
  readonly paying: boolean;
  readonly team: string | undefined;
}) {
  const { state, status, periodEnd, cancelsAtPeriodEnd } = plan;
  const date = periodEnd === null ? undefined : fullDay(periodEnd);
  let summary = ownKey
    ? `${wholeDollars(PLAN_PRICE)} a month per workspace.`
    : `${wholeDollars(PLAN_PRICE)} a month per workspace. ${wholeDollars(PLAN_INCLUDED_CREDITS)} of credits are included each month.`;
  if (state === "active") {
    summary = cancelsAtPeriodEnd
      ? `Cancelled. Carl keeps working until ${date ?? "the end of the month"}.`
      : `Renews on ${date ?? "the next billing date"}.`;
  } else if (state === "inactive") {
    summary =
      status === "blocked_region"
        ? "The plan is not available in your billing region."
        : "The plan has ended, so Carl is paused. Your purchased credits are kept.";
  }
  return (
    <Panel
      id="plan"
      title="Plan"
      help={summary}
      aside={
        <Badge tone={planBadge[state].tone}>
          {state === "active" && cancelsAtPeriodEnd ? "Ending" : planBadge[state].label}
        </Badge>
      }
    >
      <div className="panel-body">
        {status === "past_due" && (
          <p className="alert danger" role="status">
            The last payment failed. Stripe is retrying it, and Carl keeps working meanwhile.
          </p>
        )}
        {canInstall && state !== "active" && planAvailable && !paying && (
          <form method="post" action="/billing/plan/checkout">
            <TeamField team={team} />
            <BillingCountry />
            <button className="btn accent" type="submit">
              {state === "none" ? "Start the plan" : "Start the plan again"}
            </button>
          </form>
        )}
        {canInstall && state !== "none" && (
          <form method="post" action="/billing/plan/portal">
            <TeamField team={team} />
            <button className="btn" type="submit">
              Manage plan
            </button>
          </form>
        )}
        {!canInstall && state !== "active" && (
          <p className="fine">An organization owner or admin can start the plan.</p>
        )}
      </div>
    </Panel>
  );
}

const countryNames = new Intl.DisplayNames(["en"], { type: "region" });
const countryOptions = billingCountries
  .map((code) => ({ code, name: countryNames.of(code) ?? code }))
  .sort((a, b) => a.name.localeCompare(b.name, "en"));

function BillingCountry() {
  return (
    <label className="labelled billing-country">
      Billing country
      <select
        className="field"
        name="billingCountry"
        autoComplete="billing country"
        defaultValue=""
        required
      >
        <option value="" disabled>
          Country
        </option>
        {countryOptions.map(({ code, name }) => (
          <option key={code} value={code}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function PackPicker({ team }: { readonly team: string | undefined }) {
  const [custom, setCustom] = useState(false);
  return (
    <>
      <form method="post" action="/billing/checkout">
        <TeamField team={team} />
        <BillingCountry />
        <div className="packs">
          {CREDIT_PACKS.map((pack) => (
            <button key={pack} className="btn" name="pack" value={pack} type="submit">
              Add {formatUsd(pack).replace(/\.00$/, "")}
            </button>
          ))}
          <button
            className="btn"
            type="button"
            aria-expanded={custom}
            aria-controls="custom-amount"
            onClick={() => {
              setCustom(true);
            }}
          >
            Other amount
          </button>
        </div>
      </form>
      {custom && (
        <form method="post" action="/billing/checkout" id="custom-amount" className="form divided">
          <TeamField team={team} />
          <BillingCountry />
          <label htmlFor="custom-amount-input">Amount</label>
          <div className="custom-row">
            <span className="dollar">
              $
              <input
                autoFocus
                id="custom-amount-input"
                type="number"
                name="amount"
                inputMode="numeric"
                min={Number(MINIMUM_TOP_UP) / 1_000_000}
                max={Number(MAXIMUM_TOP_UP) / 1_000_000}
                step={1}
                required
                placeholder="35"
              />
            </span>
            <button className="btn accent" type="submit">
              Add credits
            </button>
          </div>
          <p className="fine">
            Whole dollars, {wholeDollars(MINIMUM_TOP_UP)} to {wholeDollars(MAXIMUM_TOP_UP)}.
          </p>
        </form>
      )}
    </>
  );
}

function AutoTopUp({ autoTopUp, canInstall, team }: CreditProps) {
  const { card, enabled, stoppedReason, chargedThisMonth, monthlyCap } = autoTopUp;
  const [checked, setChecked] = useState(enabled);
  const fields = [
    { name: "threshold", label: "When the balance falls below", value: autoTopUp.threshold },
    { name: "amount", label: "Add", value: autoTopUp.amount },
    { name: "monthlyCap", label: "Monthly limit", value: monthlyCap },
  ];
  const turningOff = enabled && !checked;
  return (
    <div id="auto-top-up" className="divided">
      {stoppedReason && (
        <p className="alert danger" role="status">
          {stopReasons[stoppedReason]} Add credits above, then turn it back on.
        </p>
      )}
      {canInstall ? (
        <form method="post" action="/billing/auto-top-up" className="auto-top-up">
          <TeamField team={team} />
          <label className="switch">
            <input
              type="checkbox"
              name="enabled"
              checked={checked}
              onChange={() => {
                setChecked((value) => !value);
              }}
            />
            <span>Top up automatically when credits run low</span>
          </label>
          <div className="auto-options" hidden={!checked}>
            <p className="fine">
              {card
                ? `Charges your saved ${cardName(card.brand)} ending ${card.last4 ?? "----"}. ${wholeDollars(chargedThisMonth)} of ${wholeDollars(monthlyCap)} used this month.`
                : "Buy a credit pack once to save your card. Auto top-up then charges it."}
            </p>
            <div className="amounts">
              {fields.map(({ name, label, value }) => (
                <label key={name} className="labelled">
                  {label}
                  <span className="dollar">
                    $
                    <input
                      type="number"
                      name={name}
                      inputMode="numeric"
                      min={1}
                      step={1}
                      required
                      defaultValue={wholeDollars(value).slice(1)}
                    />
                  </span>
                </label>
              ))}
            </div>
            <div className="row">
              <button className="btn" type="submit" disabled={!card}>
                Save auto top-up
              </button>
              {card && (
                <button
                  className="btn"
                  type="submit"
                  formAction="/billing/card/remove"
                  formNoValidate
                >
                  Remove card
                </button>
              )}
            </div>
          </div>
          {turningOff && (
            <div className="form" role="alert">
              <p className="fine">Turn off auto top-up? Carl stops when the balance runs out.</p>
              <div className="row">
                <button className="btn" type="submit" formNoValidate>
                  Turn off
                </button>
                <button
                  className="btn"
                  type="button"
                  onClick={() => {
                    setChecked(true);
                  }}
                >
                  Keep on
                </button>
              </div>
            </div>
          )}
        </form>
      ) : (
        <p className="fine">An organization owner or admin can change auto top-up.</p>
      )}
    </div>
  );
}

function AddCredits({
  autoTopUp,
  canInstall,
  team,
  heading = true,
}: CreditProps & { readonly heading?: boolean }) {
  return (
    <>
      {heading && <h3>Add credits</h3>}
      <p className="fine">Top-ups start at {wholeDollars(MINIMUM_TOP_UP)}.</p>
      <PackPicker team={team} />
      <AutoTopUp team={team} autoTopUp={autoTopUp} canInstall={canInstall} />
    </>
  );
}

function UsageLink({ team }: { readonly team: string | undefined }) {
  return (
    <WorkspaceLink to="/app/usage" team={team}>
      See usage
    </WorkspaceLink>
  );
}

function OwnKey({
  credits,
  autoTopUp,
  canInstall,
  team,
}: CreditProps & Pick<ActiveOrg, "credits">) {
  return (
    <Panel id="credits" title="AI and billing" aside={<UsageLink team={team} />}>
      <div className="panel-body">
        <p data-mode="own-key">On your own key: $0 on top of your AI bill.</p>
        <p>
          <WorkspaceLink to="/app/model" team={team}>
            Manage model and keys
          </WorkspaceLink>
        </p>
        {credits.purchased > 0 && (
          <p className="fine">
            Credits you already bought stay in your balance: <Balance amount={credits.purchased} />.
          </p>
        )}
        <details>
          <summary className="linkbtn">Add credits</summary>
          <PackPicker team={team} />
        </details>
        <AutoTopUp team={team} autoTopUp={autoTopUp} canInstall={canInstall} />
      </div>
    </Panel>
  );
}

export default function Billing({ loaderData }: Route.ComponentProps) {
  const { active, checkout, plan, autotopup, error, team } = loaderData;
  const billingError = error ? errors.get(error) : undefined;
  return (
    <>
      <PageTitle title="Billing">Your plan, credits and automatic top-ups.</PageTitle>
      {checkout === "success" && (
        <p className="alert ok" role="status">
          Payment received. Credits will appear once Stripe confirms the payment.
        </p>
      )}
      {autotopup && (
        <p className="alert ok" role="status">
          {autotopup === "card-removed"
            ? "Card removed. Auto top-up is off until you buy a credit pack again."
            : "Auto top-up settings saved."}
        </p>
      )}
      {plan === "success" && (
        <p className="alert ok" role="status">
          Payment received. Your plan and credits appear once Stripe confirms the payment.
        </p>
      )}
      {(checkout === "cancelled" || plan === "cancelled") && (
        <p className="alert" role="status">
          Checkout cancelled.
        </p>
      )}

      {billingError && (
        <p className="alert danger" role="alert">
          {billingError}
        </p>
      )}
      {active ? (
        <>
          <Plan
            team={team}
            plan={active.plan}
            planAvailable={active.planAvailable}
            canInstall={active.canInstall}
            paying={plan === "success"}
            ownKey={active.ownKey}
          />
          {active.ownKey ? (
            <OwnKey
              team={team}
              credits={active.credits}
              autoTopUp={active.autoTopUp}
              canInstall={active.canInstall}
            />
          ) : (
            <Panel id="credits" title="Credits" aside={<UsageLink team={team} />}>
              <div className="panel-body">
                <p className="balance">
                  <Balance amount={active.credits.total} />
                </p>
                <dl className="buckets">
                  <div>
                    <dt>Included this month</dt>
                    <dd>
                      <Balance amount={active.credits.included} />
                    </dd>
                    <dd className="fine" data-mode="credits">
                      Left of {wholeDollars(PLAN_INCLUDED_CREDITS)}. Used first, resets with each
                      paid month.
                    </dd>
                  </div>
                  <div>
                    <dt>Purchased</dt>
                    <dd>
                      <Balance amount={active.credits.purchased} />
                    </dd>
                    <dd className="fine">Top-ups never expire.</dd>
                  </div>
                </dl>
                <AddCredits
                  team={team}
                  autoTopUp={active.autoTopUp}
                  canInstall={active.canInstall}
                />
              </div>
            </Panel>
          )}
        </>
      ) : (
        <p className="alert" role="status">
          Your session has no active organization. Sign out and sign in again.
        </p>
      )}
    </>
  );
}
