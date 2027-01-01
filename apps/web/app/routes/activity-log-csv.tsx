import { auditCsv } from "../../src/audit.js";
import { servicesContext } from "../context.js";
import type { Route } from "./+types/activity-log-csv.js";

export function loader({ request, context }: Pick<Route.LoaderArgs, "request" | "context">) {
  return auditCsv(request, context.get(servicesContext)());
}
