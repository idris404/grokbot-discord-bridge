import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const externalImports = {
  regex: "^(?!\\.{1,2}/)",
  message: "Core layers may only import relative TypeScript modules.",
};

export default defineConfig(
  { ignores: ["dist/**", "coverage/**"] },
  js.configs.recommended,
  { files: ["src/main/**/*.ts"], languageOptions: { globals: { process: "readonly", console: "readonly" } } },
  tseslint.configs.recommended,
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          externalImports,
          {
            regex: "(?:^|/)(?:application|adapters|main)(?:/|$)",
            message: "Domain modules may only depend on domain modules.",
          },
        ],
      }],
    },
  },
  {
    files: ["src/application/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          externalImports,
          {
            regex: "(?:^|/)(?:adapters|main)(?:/|$)",
            message: "Application modules may only depend on application and domain modules.",
          },
        ],
      }],
    },
  },
);
