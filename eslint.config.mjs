import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";
import { dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const eslintConfig = [...nextCoreWebVitals, ...nextTypescript, {
  rules: {
    // TypeScript rules
    "@typescript-eslint/no-explicit-any": "off",
    "@typescript-eslint/no-unused-vars": "off",
    "@typescript-eslint/no-non-null-assertion": "off",
    "@typescript-eslint/ban-ts-comment": "off",
    "@typescript-eslint/prefer-as-const": "off",
    "@typescript-eslint/no-unused-disable-directive": "off",
    
    // React rules
    "react-hooks/exhaustive-deps": "off",
    "react-hooks/purity": "off",
    "react-hooks/preserve-manual-memoization": "off",
    // React Compiler rules that became ERRORS in eslint-config-next 16.4.x
    // (eslint-plugin-react-hooks compiler rules: 23 hits on deliberate,
    // QA-hardened patterns — effects syncing state from browser events,
    // render-time ref reads in MapCanvas). Adopting them is an app-wide
    // migration decision, out of scope for the Cloudflare staging prep
    // (which bumps eslint-config-next only to track the Next.js 16.4.6
    // security line).
    "react-hooks/set-state-in-effect": "off",
    "react-hooks/refs": "off",
    "react-hooks/immutability": "off",
    "react/no-unescaped-entities": "off",
    "react/display-name": "off",
    "react/prop-types": "off",
    "react-compiler/react-compiler": "off",
    
    // Next.js rules
    "@next/next/no-img-element": "off",
    "@next/next/no-html-link-for-pages": "off",
    
    // General JavaScript rules
    "prefer-const": "off",
    "no-unused-vars": "off",
    "no-console": "off",
    "no-debugger": "off",
    "no-empty": "off",
    "no-irregular-whitespace": "off",
    "no-case-declarations": "off",
    "no-fallthrough": "off",
    "no-mixed-spaces-and-tabs": "off",
    "no-redeclare": "off",
    "no-undef": "off",
    "no-unreachable": "off",
    "no-useless-escape": "off",
  },
}, {
  // ---- A1 quality gate: the domain core (lib/echo) is held to a stricter
  // rule family than the rest of the repo — no console noise, no accidental
  // reassignment, no loose equality, no dead variables. Existing app code
  // outside lib/echo keeps its historical leniency (widening it is not a
  // Phase 1 goal).
  files: ["lib/echo/**"],
  rules: {
    "no-console": "error",
    "prefer-const": "error",
    "eqeqeq": ["error", "smart"],
    "no-unused-vars": "off",
    "@typescript-eslint/no-unused-vars": ["error", {
      argsIgnorePattern: "^_",
      varsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    }],
  },
}, {
  // allow deliberate console use in the dev/test entry points INSIDE lib/echo
  files: ["lib/echo/__tests__/**"],
  rules: {
    "no-console": "off",
  },
}, {
  ignores: ["node_modules/**", ".next/**", "out/**", "build/**", "next-env.d.ts", "examples/**", "skills", "work/**", "download/**", "scripts/**", ".cloudflare/**", ".vinext/**", "dist/**"]
}];

export default eslintConfig;
