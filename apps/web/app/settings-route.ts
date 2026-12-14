import type { RouterContextProvider } from "react-router";
import { settingsAction, settingsPage } from "../src/dashboard-settings.js";
import { servicesContext } from "./context.js";

interface RouteArgs {
  readonly request: Request;
  readonly context: RouterContextProvider;
}

export function loader({ request, context }: RouteArgs) {
  return settingsPage(request, context.get(servicesContext)());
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
