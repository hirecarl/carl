import type { MicroUsd } from "./money.js";

export type ErrorCode =
  | "config"
  | "validation"
  | "chat_permission"
  | "insufficient_funds"
  | "installation_conflict"
  | "not_installed"
  | "spend_limit"
  | "job_limit"
  | "plan_inactive"
  | "sandbox_limit"
  | "tool_limit"
  | "model_price_unavailable"
  | "reservation"
  | "upstream"
  | "provider_busy"
  | "signature";

export class CarlError<Code extends ErrorCode = ErrorCode> extends Error {
  constructor(
    readonly code: Code,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ConfigError extends CarlError<"config"> {
  readonly keys: readonly string[];

  constructor(keysOrMessage: readonly string[] | string) {
    super(
      "config",
      typeof keysOrMessage === "string"
        ? keysOrMessage
        : `Missing or invalid configuration keys: ${keysOrMessage.join(", ")}`,
    );
    this.keys = typeof keysOrMessage === "string" ? [] : keysOrMessage;
  }
}

export class ValidationError extends CarlError<"validation"> {
  constructor(message: string) {
    super("validation", message);
  }
}

export class ChatPermissionError extends CarlError<"chat_permission"> {
  constructor(
    readonly scope: string,
    options?: ErrorOptions,
  ) {
    super("chat_permission", `Chat permission required: ${scope}`, options);
  }
}

export class InsufficientFundsError extends CarlError<"insufficient_funds"> {
  constructor() {
    super("insufficient_funds", "Insufficient available credits");
  }
}

export class InstallationConflictError extends CarlError<"installation_conflict"> {
  constructor() {
    super("installation_conflict", "Slack workspace is already linked to another organization");
  }
}

export class NotInstalledError extends CarlError<"not_installed"> {
  constructor() {
    super("not_installed", "Carl is not installed in this Slack workspace");
  }
}

export class SpendLimitError extends CarlError<"spend_limit"> {
  constructor(readonly scope: "workspace" | "member") {
    super("spend_limit", `Monthly ${scope} spend limit reached`);
  }
}

/** The job's next step could cost more than what is left under its cap (ADR 0056). */
export class JobLimitError extends CarlError<"job_limit"> {
  constructor(readonly cap: MicroUsd) {
    super("job_limit", "The job reached its spending cap");
  }
}

/** The workspace has no working hosted plan, so Carl takes no new tasks until it has one. */
export class PlanInactiveError extends CarlError<"plan_inactive"> {
  constructor() {
    super("plan_inactive", "The workspace has no active plan");
  }
}

/** A workspace on its own key used up its coding server jobs for the day. */
export class SandboxLimitError extends CarlError<"sandbox_limit"> {
  constructor(readonly limit: number) {
    super("sandbox_limit", `Daily limit of ${String(limit)} coding jobs reached`);
  }
}

/** A workspace on its own key used up its included paid-tool calls (web search and the like) for the day. */
export class ToolLimitError extends CarlError<"tool_limit"> {
  constructor(readonly limit: number) {
    super("tool_limit", `Daily limit of ${String(limit)} tool calls reached`);
  }
}

export class ModelPriceUnavailableError extends CarlError<"model_price_unavailable"> {
  constructor() {
    super(
      "model_price_unavailable",
      "Carl can't use the configured model because its pricing is unavailable.",
    );
  }
}

export class ReservationError extends CarlError<"reservation"> {
  constructor(message: string) {
    super("reservation", message);
  }
}

export class UpstreamError extends CarlError<"upstream"> {
  constructor(message: string, options?: ErrorOptions) {
    super("upstream", message, options);
  }
}

/**
 * The AI provider or the coding servers are at capacity (rate limit, quota, overload) after Carl's
 * own retries. Nothing was charged for the call that failed.
 */
export class ProviderBusyError extends CarlError<"provider_busy"> {
  constructor(options?: ErrorOptions) {
    super("provider_busy", "Carl is busy right now, try again in a minute.", options);
  }
}

export class SignatureError extends CarlError<"signature"> {
  constructor(options?: ErrorOptions) {
    super("signature", "Invalid webhook signature", options);
  }
}
