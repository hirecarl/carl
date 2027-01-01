import { index, layout, route } from "@react-router/dev/routes";
import type { RouteConfig } from "@react-router/dev/routes";

export default [
  // Public site: landing page, legal and help pages.
  layout("routes/site-layout.tsx", [
    index("routes/home.tsx"),
    route("privacy", "routes/privacy.tsx"),
    route("terms", "routes/terms.tsx"),
    route("security", "routes/security.tsx"),
    route("support", "routes/support.tsx"),
    route("guides", "routes/guides.tsx"),
    route("guides/:slug", "routes/guide.tsx"),
    route("open-page", "routes/open-page.tsx"),
    route("*", "routes/not-found.tsx"),
  ]),
  // Live guides and the public pages, for search engines.
  route("sitemap.xml", "routes/sitemap.tsx"),
  route("guides/:slug/img/:file", "routes/guide-figure.tsx"),
  route("app/usage.csv", "routes/usage-csv.tsx"),
  route("app/activity-log.csv", "routes/activity-log-csv.tsx"),
  // Signed-in app.
  layout("routes/app-layout.tsx", [
    route("app", "routes/dashboard.tsx"),
    route("app/usage", "routes/usage.tsx"),
    route("app/activity", "routes/activity.tsx"),
    route("app/activity-log", "routes/activity-log.tsx"),
    route("app/connections", "routes/connections.tsx"),
    route("app/connections/:id", "routes/connection.tsx"),
    route("app/schedules", "routes/schedules.tsx"),
    route("app/schedules/new", "routes/ready-made.tsx"),
    route("app/schedules/new/:id", "routes/new-task.tsx"),
    route("app/skills", "routes/skills.tsx"),
    route("app/skills/:scope/:name", "routes/skill.tsx"),
    route("app/memory", "routes/memory.tsx"),
    route("app/instructions", "routes/instructions.tsx"),
    route("app/model", "routes/model.tsx"),
    route("app/pages", "routes/pages.tsx"),
    route("app/api", "routes/api.tsx"),
    route("app/limits", "routes/limits.tsx"),
    route("app/billing", "routes/billing.tsx"),
    route("app/delete", "routes/delete-workspace.tsx"),
  ]),
] satisfies RouteConfig;
