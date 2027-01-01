module.exports = {
  forbidden: [
    {
      name: "no-cycles",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-app-imports-from-packages",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "apps-import-own-code-or-packages",
      severity: "error",
      from: { path: "^apps/([^/]+)/" },
      to: {
        pathNot: "^(apps/$1/|packages/[^/]+/|node_modules/)",
        dependencyTypes: ["local", "localmodule"],
      },
    },
    {
      name: "core-has-no-workspace-dependencies",
      severity: "error",
      from: { path: "^packages/core/" },
      to: { path: "^(packages/(?!core/)|@carl/(?!core(?:/|$)))" },
    },
    {
      name: "only-tests-import-testing",
      severity: "error",
      from: { pathNot: ["\\.test\\.ts$", "^apps/agent/test/fixtures/", "^packages/testing/"] },
      to: { path: "^(packages/testing/|@carl/testing(?:/|$))" },
    },
    {
      name: "no-orphans",
      severity: "error",
      from: {
        orphan: true,
        path: "^(?:(apps|packages)/[^/]+/src/|apps/web/app/)",
        pathNot: [
          "^[^/]+/[^/]+/src/index\\.ts$",
          "\\.test\\.ts$",
          "^apps/web/app/(?:(?:root|entry\\.server|routes/.*)\\.tsx|routes\\.ts)$",
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: {
      path: "(^|/)(node_modules|dist|coverage|migrations|\\.react-router|\\.turbo|\\.wrangler)(/|$)",
    },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "node", "default"],
    },
  },
};
