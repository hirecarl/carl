import type { z } from "zod";
import type {
  AuditCursor,
  AuditFilter,
  AuditRow,
  McpPreset,
  McpOwnApp,
  MemberId,
  MemberRole,
  MicroUsd,
  ModelSpec,
  SkillScope,
  SkillSummary,
  OrgId,
  TaskId,
  ToolPolicy,
  WipePreview,
  WorkspaceId,
  auditExport,
} from "@carl/core";
import type { HomeState, KeyProvider, SlackNames } from "@carl/slack";

export interface ActivityRow {
  readonly taskId: TaskId;
  readonly kind: "message" | "schedule" | "test" | "api";
  readonly status: "running" | "waiting" | "done" | "stopped" | "limited" | "failed" | "expired";
  readonly channelId: string;
  readonly link: string | null;
  readonly tool: string | null;
  readonly connection: string | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly prompt?: string | undefined;
  readonly cost?: MicroUsd;
}

/** One API token, without its text (ADR 0055). */
interface ApiToken {
  readonly id: string;
  readonly name: string;
  readonly memberId: MemberId;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
}
export type ApiChange =
  | {
      readonly kind: "create";
      readonly name: string;
      readonly expiresInDays: 30 | 90 | 365 | null;
    }
  | { readonly kind: "revoke"; readonly id: string }
  | { readonly kind: "access"; readonly enabled: boolean };

/** A published page as its owner or an admin sees it (ADR 0057). */
interface PublishedPage {
  readonly id: string;
  readonly own: boolean;
  readonly owner: MemberId;
  /** Null for another member's page that only they can open. */
  readonly title: string | null;
  readonly link: string;
  readonly latest: number;
  readonly members: boolean;
  readonly public: boolean;
  readonly updatedAt: number;
  readonly expiresAt: number;
}
export type PageChange =
  | { readonly kind: "stop_public" | "make_private" | "delete"; readonly id: string }
  | { readonly kind: "public"; readonly enabled: boolean };

type Status = "pending" | "active" | "needs_auth" | "disabled" | "failed";
export interface Caller {
  readonly workspaceId: WorkspaceId;
  readonly memberId: MemberId;
  readonly orgId: OrgId;
}
export interface Connection {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly status: Status;
  readonly private: boolean;
  /** Members other than the owner and admins can only read with it. */
  readonly readOnly?: boolean;
}
export type Action =
  | { readonly kind: "connect"; readonly target: string; readonly private: boolean }
  | {
      readonly kind: "connect-api";
      readonly target: string;
      readonly private: boolean;
      readonly name?: string;
    }
  | {
      readonly kind: "connect-own-app";
      readonly target: string;
      readonly private: boolean;
      readonly app: McpOwnApp;
    }
  | { readonly kind: "reconnect" | "disconnect" | "enable" | "disable"; readonly id: string }
  | { readonly kind: "allow" | "deny" | "ask"; readonly id: string; readonly tool: string }
  | { readonly kind: "members"; readonly id: string; readonly level: "read" | "write" };

type SettingsChange =
  | {
      readonly kind: "brand-kit";
      readonly text: {
        readonly colors: string;
        readonly font: string;
        readonly tone: string;
      };
      readonly logo?: Uint8Array | "remove" | undefined;
    }
  | { readonly kind: "instructions"; readonly text: string }
  | { readonly kind: "model"; readonly value: string }
  | { readonly kind: "mode"; readonly mode: "credits" | "own" }
  | { readonly kind: "save-key"; readonly provider: KeyProvider; readonly key: string }
  | { readonly kind: "remove-key"; readonly provider: KeyProvider }
  | { readonly kind: "delete-fact"; readonly channelId: string; readonly id: number }
  | { readonly kind: "learning"; readonly channels: readonly string[] }
  | { readonly kind: "always-allow"; readonly shown: boolean }
  | {
      readonly kind: "member-access";
      readonly mode: "everyone" | "chosen";
      readonly members: readonly MemberId[];
    }
  | { readonly kind: "default-limit"; readonly amount: string }
  | { readonly kind: "member-limit"; readonly member: MemberId; readonly amount: string };

interface DashboardSettings {
  readonly role: "admin" | "member";
  readonly model: Pick<HomeState["model"], "current" | "source"> &
    Partial<Pick<HomeState["model"], "options">>;
  readonly aiMode:
    | (Pick<NonNullable<HomeState["aiMode"]>, "mode"> & { readonly sandboxDailyCap?: number })
    | undefined;
  readonly alwaysAllowShown?: boolean | undefined;
  /** Admins only. Null means everyone can use Carl. */
  readonly chosenMembers?: readonly MemberId[] | null | undefined;
  readonly instructions: HomeState["instructions"];
  /** Admins only. Empty strings for what isn't set; `logo` is an image address. */
  readonly brand?:
    | {
        readonly colors: string;
        readonly font: string;
        readonly tone: string;
        readonly logo?: string | undefined;
      }
    | undefined;
  readonly spend: Pick<HomeState["spend"], "member"> &
    Partial<Pick<HomeState["spend"], "workspace">>;
  readonly memory: HomeState["memory"];
  readonly receipts: HomeState["receipts"];
  readonly modelKeys?: HomeState["modelKeys"];
  readonly learningChannels?: readonly string[];
}

interface ScheduleRun {
  readonly occurrence: number;
  readonly trigger: "timer" | "manual" | "webhook" | "github" | "slack" | "test";
  readonly outcome: "done" | "waiting" | "failed" | "limited";
  readonly cost: number;
  readonly permalink: string | null;
  readonly reason?: string | null | undefined;
}

export interface DashboardSchedule {
  readonly id: string;
  readonly prompt: string;
  readonly schedule: string;
  readonly tz: string;
  readonly status: "active" | "paused" | "done" | "deleted";
  readonly nextFireAt: number | null;
  readonly model: ModelSpec | null;
  readonly connections?: readonly string[];
  readonly runs: readonly ScheduleRun[];
}

/** Without a channel, Carl sends the results to the member directly. */
interface NewTask {
  readonly prompt: string;
  readonly days: number[];
  readonly time: string;
  readonly channelId?: string | undefined;
  /** An empty list uses no connections, even if the prompt names them. */
  readonly connectionIds: string[];
  readonly model?: string;
}

interface Notice {
  readonly notice: string;
}

export const learnedSearchLimit = 200;

export interface LearnedFacts {
  readonly facts: readonly {
    readonly id: number;
    readonly text: string;
    readonly permalink: string;
    readonly channel: string;
    readonly observed_at: number;
  }[];
  readonly more: boolean;
}

interface SavedSkill extends SkillSummary {
  readonly updatedBy: MemberId;
  readonly updatedAt: number;
}
interface SkillText {
  readonly instructions: string;
  readonly files: Readonly<Record<string, string>>;
}
interface ProposedSkill extends SkillSummary {
  readonly id: string;
  readonly proposedBy: MemberId;
  /** Carl had read text from other people or services before the member asked for it. */
  readonly outside: boolean;
  readonly createdAt: number;
}
export type SkillTarget =
  { readonly scope: SkillScope; readonly name: string } | { readonly proposal: string };
export type SkillChange =
  | {
      readonly kind: "save";
      readonly scope: SkillScope;
      readonly skill: SkillSummary & {
        readonly instructions: string;
        /** Omitted to keep the files the skill has. */
        readonly files?: Record<string, string>;
      };
      /** Refuse instead of replacing a skill that has this name. */
      readonly create?: boolean;
    }
  | { readonly kind: "delete" | "add"; readonly scope: SkillScope; readonly name: string }
  | { readonly kind: "approve" | "reject"; readonly id: string };

/** ConnectionsApi RPCs over the CARL_AGENT service binding. */
export interface ConnectionsBinding {
  list(caller: Caller): Promise<{
    readonly role: MemberRole;
    readonly connections: readonly (Connection & { readonly preset: McpPreset | null })[];
    readonly notSetUp: readonly McpPreset[];
    readonly ownAppRedirectUrl?: string;
  }>;
  detail(caller: Caller & { readonly id: string }): Promise<{
    readonly role: MemberRole;
    readonly connection?: Connection & {
      readonly ownAppSaved?: boolean;
      /** This member may change what others may do with it. */
      readonly setsLevel?: boolean;
      readonly tools: readonly {
        readonly name: string;
        readonly policy: ToolPolicy;
        readonly alwaysAllowed?: boolean;
      }[];
    };
  }>;
  run(
    request: Caller & { readonly action: Action },
  ): Promise<
    | { readonly kind: "redirect"; readonly url: string }
    | { readonly kind: "message"; readonly text: string }
  >;
  settings(caller: Caller): Promise<DashboardSettings | { readonly role: "ineligible" }>;
  /** Undefined when the caller may not see these names. */
  directory(
    request: Caller & { readonly kind: "channels" | "members" },
  ): Promise<SlackNames | undefined>;
  changeSettings(
    request: Caller & { readonly action: SettingsChange },
  ): Promise<Notice & { readonly keySaved?: true }>;
  learnedFacts(request: Caller & { readonly query: string }): Promise<LearnedFacts | undefined>;
  forgetLearnedFact(request: Caller & { readonly id: number }): Promise<Notice>;
  /** Workspace skills, the caller's own, and the proposals the caller can act on. */
  skills(caller: Caller): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly workspace: readonly SavedSkill[];
        readonly personal: readonly SavedSkill[];
        readonly proposals: readonly ProposedSkill[];
        readonly starters: readonly SkillSummary[];
      }
  >;
  skill(request: Caller & { readonly target: SkillTarget }): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly skill?:
          | (SavedSkill & SkillText & { readonly scope: SkillScope })
          | (ProposedSkill & SkillText & { readonly replaces: boolean })
          | undefined;
      }
  >;
  changeSkill(request: Caller & { readonly change: SkillChange }): Promise<Notice>;
  /** The caller's own API tokens, or the workspace's when they are an admin. */
  apiTokens(caller: Caller): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly enabled: boolean;
        readonly tokens: readonly ApiToken[];
      }
  >;
  /** The result holds a new token's text once. Nothing can read it again. */
  changeApiTokens(
    request: Caller & { readonly change: ApiChange },
  ): Promise<Notice & { readonly token?: string }>;
  /** The caller's own pages, or the workspace's when they are an admin. */
  pages(caller: Caller): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly overview?: {
          readonly publicLinks: boolean;
          readonly pages: readonly PublishedPage[];
        };
      }
  >;
  changePages(request: Caller & { readonly change: PageChange }): Promise<Notice>;
  /** A short-lived link to a page for a signed-in member who may open it. */
  openPage(request: {
    readonly workspaceId: WorkspaceId;
    readonly memberId: MemberId;
    readonly page: string;
  }): Promise<string | undefined>;
  schedules(
    caller: Caller,
  ): Promise<
    | { readonly role: "ineligible" }
    | { readonly role: "admin" | "member"; readonly schedules: readonly DashboardSchedule[] }
  >;
  activity(caller: Caller): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly rows: readonly ActivityRow[];
        readonly canAudit?: boolean;
      }
  >;
  audit(
    request: Caller & { readonly filter: AuditFilter },
  ): Promise<
    | { readonly role: "ineligible" | "member" }
    | { readonly role: "admin"; readonly rows: readonly AuditRow[] }
  >;
  auditExport(request: Caller & { readonly query: z.input<typeof auditExport> }): Promise<
    | { readonly role: "ineligible" | "member" }
    | {
        readonly role: "admin";
        readonly rows: readonly AuditRow[];
        readonly next?: AuditCursor | undefined;
      }
  >;
  /** The preview is for workspace admins only. */
  wipePreview(
    caller: Caller,
  ): Promise<
    | { readonly role: "ineligible" | "member" }
    | { readonly role: "admin"; readonly preview: WipePreview }
  >;
  changeWipe(
    request: Caller & {
      readonly action:
        { readonly kind: "delete"; readonly name: string } | { readonly kind: "cancel" };
    },
  ): Promise<Notice>;
  taskDefaults(caller: Caller): Promise<
    | { readonly role: "ineligible" }
    | {
        readonly role: "admin" | "member";
        readonly tz: string;
        /** The most one run can cost, if the workspace's model has a price. */
        readonly cost: MicroUsd | undefined;
        readonly models: readonly {
          readonly spec: ModelSpec;
          readonly cost: MicroUsd | undefined;
        }[];
        /** IDs of the public channels the member is in, if Slack could list them. */
        readonly memberChannels: readonly string[] | undefined;
      }
  >;
  createSchedule(
    request: Caller & { readonly task: NewTask },
  ): Promise<Notice | { readonly created: string }>;
  changeSchedule(
    request: Caller & {
      readonly action: {
        readonly scheduleId: string;
        readonly action: "run" | "pause" | "resume" | "delete";
      };
    },
  ): Promise<Notice>;
}
