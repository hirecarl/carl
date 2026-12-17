import type { RouterContextProvider } from "react-router";
import { settingsAction, settingsPage } from "../src/dashboard-settings.js";
import { openRouterNotice } from "../src/openrouter.js";
import { servicesContext } from "./context.js";

interface RouteArgs {
  readonly request: Request;
  readonly context: RouterContextProvider;
}

export function loader({ request, context }: RouteArgs) {
  return settingsPage(request, context.get(servicesContext)());
}

export async function modelLoader(args: RouteArgs) {
  const data = await loader(args);
  if (data instanceof Response) return data;
  return { ...data, openRouter: openRouterNotice(args.request) };
}

export function channelsLoader({ request, context }: RouteArgs) {
  return settingsPage(request, context.get(servicesContext)(), "channels");
}

export function membersLoader({ request, context }: RouteArgs) {
  return settingsPage(request, context.get(servicesContext)(), "members");
}

export function action({ request, context }: RouteArgs) {
  return settingsAction(request, context.get(servicesContext)());
}
