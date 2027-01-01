import { withTrustedVisitorIp } from "@carl/billing";
import { UpstreamError } from "@carl/core";
import type { WebEnv } from "./services.js";

type Services = ReturnType<WebEnv["Variables"]["services"]>;

export async function authForm(
  request: Request,
  services: Services,
  action: "signIn" | "signOut",
  /** Where a sign-in ends. Only a path Carl built itself. */
  callbackURL?: string,
) {
  if (request.headers.get("Origin") !== services.config.BETTER_AUTH_URL) {
    return new Response("Invalid request origin", { status: 403 });
  }

  const visitor = withTrustedVisitorIp(request, services.config.EDGE_SHARED_SECRET);
  const response = await (action === "signIn"
    ? services.auth.signIn(visitor.headers, callbackURL)
    : services.auth.signOut(visitor.headers));
  if (response.status === 429) {
    return new Response("Too many sign-in attempts. Please wait a minute and try again.", {
      status: 429,
      headers: { "Retry-After": response.headers.get("X-Retry-After") ?? "60" },
    });
  }
  const location = action === "signIn" ? response.headers.get("location") : "/";
  if (!response.ok || !location)
    throw new UpstreamError("Could not complete the authentication request");
  const headers = new Headers({ Location: location });
  for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}
