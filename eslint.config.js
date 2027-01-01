import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import importX from "eslint-plugin-import-x";
import tseslint from "typescript-eslint";

const files = ["**/*.{ts,tsx}"];

export default defineConfig(
  globalIgnores([
    "**/.turbo/**",
    "**/coverage/**",
    "**/dist/**",
    "**/.wrangler/**",
    "**/.react-router/**",
  ]),
  {
    files,
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "import-x": importX },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { disallowTypeAnnotations: true, fixStyle: "separate-type-imports" },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression", message: "Dynamic import() needs an ADR" },
      ],
      "import-x/first": "error",
      "no-console": "error",
    },
  },
  {
    files: ["**/*.test.ts", "packages/testing/**/*.ts"],
    rules: { "@typescript-eslint/consistent-type-assertions": "off" },
  },
  {
    files: [
      "apps/agent/src/{spend-notices,workspace-{activity,agent,brand,context,ledger,limits,memory,schedules,settings}}.ts",
      "apps/agent/src/{approvals/store,schedule-followers,schedule-jobs,schedule-unread,schedule-watches,task-results,thread-questions}.ts",
    ],
    rules: {
      "@typescript-eslint/no-unused-expressions": ["error", { allowTaggedTemplates: true }],
    },
  },
  {
    files: ["apps/web/app/**/*.tsx"],
    extends: [reactHooks.configs.flat.recommended],
  },
  prettier,
);
