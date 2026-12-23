import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const typescriptFiles = ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts"];
const lintedFiles = ["src/**/*.{js,ts}", "tests/**/*.{js,ts}", "scripts/**/*.{js,ts}"];

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/artifacts/**",
      "**/reports/**",
      "**/runs/**",
      "**/.scannerwork/**",
      "**/.omega/**",
      "**/*.sqlite",
      "**/*.db",
      "**/*.lcov",
      "**/coverage-final.json",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: typescriptFiles,
  })),
  {
    files: lintedFiles,
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-async-promise-executor": "error",
      "no-duplicate-imports": "error",
      "no-promise-executor-return": "error",
    },
  },
  {
    files: typescriptFiles,
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // TypeScript's compiler handles undefined names in TS files; core no-undef misreads type-only references.
      "no-undef": "off",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/explicit-module-boundary-types": "warn",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
);
