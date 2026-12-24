import { usageCsv } from "../../src/usage-csv.js";
import { servicesContext } from "../context.js";
import type { Route } from "./+types/usage-csv.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return usageCsv(request, context.get(servicesContext)());
}
