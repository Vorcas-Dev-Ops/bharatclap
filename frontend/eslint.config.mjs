import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Gate: code the browser loads must not encode a machine. A loopback default
    // becomes a request to the visitor's own computer in a production bundle.
    // Same rule, plus the per-service URL ban, in scripts/check-client-urls.mjs
    // (which also checks the built output).
    files: [
      "app/**/*.ts",
      "app/**/*.tsx",
      "components/**/*.tsx",
      "context/**/*.tsx",
      "hooks/**/*.ts",
      "lib/**/*.ts",
      "services/**/*.ts",
      "utils/**/*.ts",
      "config/**/*.ts",
    ],
    ignores: ["e2e/**", "scripts/**", "next-env.d.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "Literal[value=/https?:\\/\\/[^'\"]*(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)/i]",
          message:
            "No loopback URL in browser code. Use API_BASE/API_ROOT from @/utils/apiBase (see scripts/check-client-urls.mjs).",
        },
        {
          selector:
            "TemplateElement[value.raw=/https?:\\/\\/[^`]*(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)/i]",
          message:
            "No loopback URL in browser code. Use API_BASE/API_ROOT from @/utils/apiBase (see scripts/check-client-urls.mjs).",
        },
        {
          selector: "MemberExpression[property.name=/^NEXT_PUBLIC_[A-Z]+_SERVICE_URL$/]",
          message:
            "Per-service NEXT_PUBLIC_*_SERVICE_URL is not allowed; the browser talks to the gateway only (@/utils/apiBase).",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // The tracked copy of the ambient `next` types. It is a declaration file
    // with no logic, like the generated `next-env.d.ts` next to it, so it is
    // not application code and must not move the lint baseline counts.
    "types/next-env-globals.d.ts",
  ]),
]);

export default eslintConfig;
