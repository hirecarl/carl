import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const orgs = sqliteTable("orgs", {
  // Matches the Better Auth organization ID.
  id: text("id").primaryKey(),
  createdAt: integer("created_at").notNull(),
  // The customer on the credits Stripe account: credit packs, saved card, auto top-up.
  stripeCustomerId: text("stripe_customer_id").unique(),
  // The customer on the plan's Stripe account, when the plan is billed on a separate account.
  planStripeCustomerId: text("plan_stripe_customer_id").unique(),
});

export const slackInstallations = sqliteTable(
  "slack_installations",
  {
    teamId: text("team_id").notNull(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    teamName: text("team_name"),
    botUserId: text("bot_user_id").notNull(),
    botTokenSealed: text("bot_token_sealed").notNull(),
    installedBy: text("installed_by").notNull(),
    installedAt: integer("installed_at").notNull(),
    knowledgeConsentedAt: integer("knowledge_consented_at"),
    welcomedAt: integer("welcomed_at"),
  },
  (table) => [
    uniqueIndex("slack_installations_team_id").on(table.teamId),
    index("slack_installations_org_id").on(table.orgId),
  ],
);

export const slackKnowledgeWipes = sqliteTable(
  "slack_knowledge_wipes",
  {
    teamId: text("team_id").notNull(),
    orgId: text("org_id").notNull(),
    installedAt: integer("installed_at").notNull(),
    consentedAt: integer("consented_at"),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.orgId, table.installedAt] })],
);

export const balances = sqliteTable(
  "balances",
  {
    orgId: text("org_id")
      .primaryKey()
      .references(() => orgs.id),
    // Credits granted each paid billing cycle. Wiped when the next cycle is granted.
    included: integer("included_micro_usd").notNull(),
    // Credits bought as top-ups. They never expire.
    purchased: integer("purchased_micro_usd").notNull(),
  },
  (table) => [
    check("balances_non_negative", sql`${table.purchased} >= 0`),
    check("balances_included_non_negative", sql`${table.included} >= 0`),
    check("balances_safe_integer", sql`${table.purchased} <= 9007199254740991`),
    check("balances_included_safe_integer", sql`${table.included} <= 9007199254740991`),
  ],
);

export const ledgerEntries = sqliteTable(
  "ledger_entries",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    kind: text("kind", {
      enum: ["topup", "reserve", "settle", "release", "refund", "grant", "expire"],
    }).notNull(),
    amount: integer("amount_micro_usd").notNull(),
    // The part of the amount that moved in the included bucket (the rest is purchased).
    included: integer("included_micro_usd").notNull().default(0),
    reservationId: text("reservation_id"),
    memberId: text("member_id"),
    taskId: text("task_id"),
    spendKind: text("spend_kind", { enum: ["model", "sandbox", "tool"] }),
    idempotencyKey: text("idempotency_key").notNull(),
    priceTableVersion: text("price_table_version"),
    modelSpec: text("model_spec", { mode: "json" }),
    // Settled model calls only: the tokens the provider reported, for own-key receipts.
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("ledger_org_idempotency").on(table.orgId, table.idempotencyKey),
    index("ledger_org_created_at").on(table.orgId, table.createdAt),
    uniqueIndex("ledger_org_reservation")
      .on(table.orgId, table.reservationId)
      .where(sql`${table.kind} = 'reserve'`),
    uniqueIndex("ledger_org_terminal")
      .on(table.orgId, table.reservationId)
      .where(sql`${table.kind} IN ('settle', 'release')`),
    check("ledger_amount_range", sql`${table.amount} BETWEEN 0 AND 9007199254740991`),
  ],
);

export const stripeEvents = sqliteTable("stripe_events", {
  id: text("event_id").primaryKey(),
  processedAt: integer("processed_at").notNull(),
});

export const githubInstallations = sqliteTable(
  "github_installations",
  {
    installationId: integer("installation_id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type").notNull(),
    linkedBy: text("linked_by").notNull(),
    linkedAt: integer("linked_at").notNull(),
    lastEventAt: integer("last_event_at"),
  },
  (table) => [index("github_installations_org_id").on(table.orgId)],
);

// One row per checkout request, including refused ones, with the country Cloudflare
// detected for the visitor's IP.
export const checkoutAttempts = sqliteTable(
  "checkout_attempts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    pack: integer("pack_micro_usd").notNull(),
    // A credit top-up or the monthly plan; `pack` is the amount charged either way.
    kind: text("kind", { enum: ["credits", "plan"] })
      .notNull()
      .default("credits"),
    ipCountry: text("ip_country"),
    billingCountry: text("billing_country"),
    outcome: text("outcome", {
      enum: ["created", "blocked_ip_country", "blocked_billing_country", "blocked_unknown_country"],
    }).notNull(),
    stripeSessionId: text("stripe_session_id").unique(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("checkout_attempts_org_created_at").on(table.orgId, table.createdAt)],
);

// Auto top-up settings, one row per organization. Enabling records who consented, and
// from which IP country when the change came from the web dashboard.
export const autoTopUps = sqliteTable(
  "auto_top_ups",
  {
    orgId: text("org_id")
      .primaryKey()
      .references(() => orgs.id),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    threshold: integer("threshold_micro_usd").notNull(),
    amount: integer("amount_micro_usd").notNull(),
    monthlyCap: integer("monthly_cap_micro_usd").notNull(),
    stoppedReason: text("stopped_reason", {
      enum: [
        "declined",
        "needs_authentication",
        "card_unavailable",
        "blocked_region",
        "unconfirmed",
        "payment_reversed",
      ],
    }),
    consentedBy: text("consented_by"),
    consentedAt: integer("consented_at"),
    consentIpCountry: text("consent_ip_country"),
    // UTC month (YYYY-MM) whose cap notice was sent, so admins get one per month.
    capNoticeMonth: text("cap_notice_month"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check("auto_top_ups_positive", sql`${table.threshold} > 0 AND ${table.amount} > 0`),
    check("auto_top_ups_cap_covers_amount", sql`${table.monthlyCap} >= ${table.amount}`),
  ],
);

// The card saved by the latest Checkout payment, charged off-session by auto top-up.
export const savedCards = sqliteTable("saved_cards", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => orgs.id),
  paymentMethodId: text("payment_method_id").notNull(),
  brand: text("brand"),
  last4: text("last4"),
  expMonth: integer("exp_month"),
  expYear: integer("exp_year"),
  billingCountry: text("billing_country"),
  savedAt: integer("saved_at").notNull(),
});

// One row per off-session charge attempt. `pending` covers the Stripe call and the
// wait for its webhook, and at most one charge per organization is ever open.
export const autoTopUpCharges = sqliteTable(
  "auto_top_up_charges",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    amount: integer("amount_micro_usd").notNull(),
    month: text("month").notNull(),
    status: text("status", { enum: ["pending", "credited", "failed", "blocked"] }).notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    paymentIntentId: text("payment_intent_id").unique(),
    failureCode: text("failure_code"),
    billingCountry: text("billing_country"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("auto_top_up_charges_one_open")
      .on(table.orgId)
      .where(sql`${table.status} = 'pending'`),
    index("auto_top_up_charges_org_month").on(table.orgId, table.month),
  ],
);

// One row per Stripe subscription of the hosted plan. Webhooks keep it current; the newest
// Stripe event wins. A subscription refused for a blocked billing country keeps that country.
export const subscriptions = sqliteTable(
  "subscriptions",
  {
    stripeSubscriptionId: text("stripe_subscription_id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    status: text("status", {
      enum: [
        "incomplete",
        "incomplete_expired",
        "trialing",
        "active",
        "past_due",
        "canceled",
        "unpaid",
        "paused",
      ],
    }).notNull(),
    // End of the paid period in epoch milliseconds; Carl works until then even after a cancel.
    currentPeriodEnd: integer("current_period_end"),
    cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull(),
    blockedCountry: text("blocked_country"),
    // When a refund or dispute on a plan payment ended the plan, in epoch milliseconds.
    reversedAt: integer("reversed_at"),
    // The period end (epoch milliseconds) whose included credits were granted, so a cycle that
    // began on the workspace's own key can grant them once when it switches back to credits.
    creditedPeriodEnd: integer("credited_period_end"),
    // The period end (epoch milliseconds) of the newest paid invoice processed, whether or not it
    // granted credits. A switch to credits grants only for a period whose invoice is in already.
    paidPeriodEnd: integer("paid_period_end"),
    // When Stripe created the subscription (epoch seconds): of two plans on one workspace, the
    // oldest is kept.
    stripeCreated: integer("stripe_created"),
    // When Carl refused this subscription as a duplicate plan and refunded it, in epoch
    // milliseconds. Carl's own refund is not a customer's reversal.
    refusedAt: integer("refused_at"),
    // Stripe event time in epoch seconds of the newest event applied.
    eventCreated: integer("event_created").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("subscriptions_org_id").on(table.orgId)],
);

// Whether a workspace runs on its own AI key instead of Carl's credits. Keys are saved per
// workspace and its own admins choose, so one workspace never switches another. No row, or a row
// made for another organization (the workspace was relinked), means credits. Model calls and
// coding server time on its own key are not charged; the plan webhook grants no included credits
// only when every workspace of the organization runs on its own key.
export const workspaceAiSettings = sqliteTable(
  "workspace_ai_settings",
  {
    teamId: text("team_id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    ownKey: integer("own_key", { mode: "boolean" }).notNull(),
    setBy: text("set_by").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("workspace_ai_settings_org_id").on(table.orgId)],
);

// Hosted Google Analytics. Each server-verified conversion is sent once, keyed by what it counts
// (`sign_up:<user>`, `add_to_slack:<team>`, `purchase:<payment>`).
export const analyticsEvents = sqliteTable("analytics_events", {
  key: text("key").primaryKey(),
  createdAt: integer("created_at").notNull(),
});

// The browser that last started a Checkout for the organization, so a webhook-confirmed purchase
// is credited to the visit that led to it. Only the GA client ID, never a person.
export const analyticsClients = sqliteTable("analytics_clients", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => orgs.id),
  clientId: text("client_id").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
