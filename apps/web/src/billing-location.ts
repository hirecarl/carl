import { workspaceId } from "@carl/core";

const billingErrors = new Set([
  "amount",
  "region",
  "plan-unavailable",
  "plan-active",
  "auto-top-up-card",
  "auto-top-up-invalid",
]);

export function legacyBillingLocation(url: URL) {
  const params = url.searchParams;
  if (params.has("installed") || params.has("github")) return undefined;
  const error = params.get("error");
  if (
    ["checkout", "plan", "autotopup"].some((key) => params.has(key)) ||
    (error && billingErrors.has(error))
  ) {
    return `/app/billing${url.search}`;
  }
}

export function billingLocation(
  fields: FormData,
  result?: Record<string, string>,
  anchor?: string,
) {
  const params = new URLSearchParams(result);
  const team = workspaceId.safeParse(fields.get("team"));
  if (team.success) params.set("team", team.data);
  const query = params.size ? `?${params.toString()}` : "";
  return `/app/billing${query}${anchor ? `#${anchor}` : ""}`;
}
