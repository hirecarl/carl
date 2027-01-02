import type { BrandText, McpPreset, MemberId, MicroUsd, ModelSpec, TaskReceipt } from "@carl/core";

/** Providers whose keys a workspace can save from App Home. */
export type KeyProvider = "anthropic" | "openai" | "google" | "openrouter";

/** A model an admin may choose. On Carl's AI it carries its price per million tokens. */
export interface ModelOption extends ModelSpec {
  /** Per million tokens, Carl's fee included. Only on Carl's AI (credits). */
  readonly price?: { readonly input: MicroUsd; readonly output: MicroUsd } | undefined;
}

export interface ModelHome {
  readonly current: ModelSpec;
  /**
   * `workspace` when an admin chose it in App Home, `environment` for MODEL_PROVIDER/MODEL_ID,
   * `default` for the first model the workspace's own keys can run.
   */
  readonly source: "workspace" | "environment" | "default";
  /** Models an admin may choose. Empty for members. */
  readonly options: readonly ModelOption[];
  /** Hosted, on Carl's AI: the fee in basis points that each option's `price` includes. */
  readonly feeBps?: number | undefined;
}

export interface ModelKeysHome {
  /** False until MCP_TOKEN_ENCRYPTION_KEY is set, so keys cannot be saved from Slack. */
  readonly storage: boolean;
  readonly providers: readonly {
    readonly provider: KeyProvider;
    readonly status: "stored" | "environment" | "unset";
  }[];
}

/** Hosted only: who pays for the AI. On their own key a workspace pays the plan and nothing on top. */
export interface AiModeHome {
  readonly mode: "credits" | "own";
  /** Coding server jobs a day on the workspace's own key. */
  readonly sandboxDailyCap: number;
}

export interface ConnectionsHome {
  /** Undefined when MCP is not configured for this deployment. */
  readonly mcp:
    | readonly {
        readonly name: string;
        /** Absent for a connection added by URL, and for another member's private one. */
        readonly preset?: McpPreset | null;
        readonly status: string;
      }[]
    | undefined;
  /** Presets whose vendor needs a pre-registered OAuth client this deployment hasn't set. */
  readonly notSetUp?: readonly McpPreset[];
  readonly github: boolean;
  readonly githubDelivery?: { readonly lastEventAt: number | null; readonly verified: boolean };
  /** Hosted only: the web app's Connections page. */
  readonly webUrl?: string | undefined;
  /** Self-hosted only: App Home can open the custom OAuth connection form. */
  readonly ownApp?: boolean;
}

export type BudgetView =
  | { readonly kind: "cap"; readonly cap: MicroUsd; readonly used: MicroUsd }
  | {
      readonly kind: "balance";
      readonly base: MicroUsd;
      readonly used: MicroUsd;
      readonly available: MicroUsd;
    };

export type DefaultLimitView =
  | { readonly kind: "limit"; readonly amount: MicroUsd }
  | { readonly kind: "none" }
  | { readonly kind: "inherit" };

export interface SpendHome {
  readonly member: {
    readonly spent: MicroUsd;
    readonly limit: MicroUsd | undefined;
    readonly remaining: MicroUsd | undefined;
  };
  /** Admins only. */
  readonly workspace:
    | {
        readonly month: { readonly total: MicroUsd };
        readonly budget: BudgetView | undefined;
        readonly defaultLimit: {
          readonly setting: DefaultLimitView;
          readonly effective: MicroUsd | undefined;
        };
        readonly overrides: readonly { readonly memberId: MemberId; readonly limit: MicroUsd }[];
      }
    | undefined;
}

export interface MemoryHome {
  readonly facts: readonly {
    readonly id: number;
    readonly channelId: string;
    readonly text: string;
  }[];
  /** All saved facts, which can exceed the facts listed. */
  readonly total: number;
}

/** Hosted admins only: prepaid auto top-up, saved from App Home or the web dashboard. */
export interface AutoTopUpHome {
  readonly enabled: boolean;
  readonly threshold: MicroUsd;
  readonly amount: MicroUsd;
  readonly monthlyCap: MicroUsd;
  readonly chargedThisMonth: MicroUsd;
  readonly stoppedReason:
    | "declined"
    | "needs_authentication"
    | "card_unavailable"
    | "blocked_region"
    | "unconfirmed"
    | "payment_reversed"
    | null;
  readonly card: { readonly brand: string | null; readonly last4: string | null } | undefined;
  /** Where admins buy credits and save a card. */
  readonly dashboardUrl: string | undefined;
}

/** Who may use Carl (ADR 0058). */
export interface WhoMayUseHome {
  /** Null means everyone in the workspace. Admins always may. */
  readonly chosen: readonly MemberId[] | null;
  /** Self-hosted only: App Home offers the change. Hosted admins use the web dashboard. */
  readonly editable: boolean;
}

/** The brand kit as App Home shows it (ADR 0061). */
export interface BrandHome extends BrandText {
  /** Whether a logo is saved. */
  readonly logo: boolean;
}

export interface ScheduleHome {
  readonly id: string;
  readonly prompt: string;
  /** In words, like "Every weekday at 09:00". */
  readonly schedule: string;
  readonly status: "active" | "paused" | "done";
  /** The next run in the schedule's time zone. */
  readonly next: string | undefined;
  readonly last: "done" | "waiting" | "failed" | "limited" | undefined;
}

export interface SchedulesHome {
  readonly items: readonly ScheduleHome[];
  readonly total: number;
}

/** Everything App Home shows one member. Admin-only data is absent for members. */
export interface HomeState {
  readonly isAdmin: boolean;
  readonly model: ModelHome;
  /** Self-host keys are always used; hosted keys only once the workspace is on its own key. */
  readonly modelKeys: ModelKeysHome | undefined;
  /** Hosted only. */
  readonly aiMode?: AiModeHome;
  /** Workspace instructions Carl adds to every task. Admins edit them; members read them. */
  readonly instructions?: string | undefined;
  /** Admins only. */
  readonly whoMayUse?: WhoMayUseHome | undefined;
  /** Self-hosted admins only. */
  readonly brand?: BrandHome | undefined;
  readonly connections: ConnectionsHome;
  /** This member's own scheduled tasks. */
  readonly schedules?: SchedulesHome | undefined;
  readonly spend: SpendHome;
  readonly memory: MemoryHome;
  readonly autoTopUp?: AutoTopUpHome;
  /** Hosted only: this member's latest task receipts, newest first. */
  readonly receipts?: readonly TaskReceipt[];
}
