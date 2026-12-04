import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const tsConfigs = [
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
];

export default tseslint.config(
  {
    ignores: ["coverage/**", "dist/**", "node_modules/**", "eval/results/**"],
  },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2024,
      globals: globals.node,
      sourceType: "module",
    },
  },
  {
    files: ["src/**/*.ts", "tests/**/*.ts", "eval/**/*.ts", "vitest.config.ts"],
    extends: [js.configs.recommended, ...tsConfigs],
    languageOptions: {
      ecmaVersion: 2024,
      globals: globals.node,
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.tooling.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      sourceType: "module",
    },
    rules: {
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        {
          assertionStyle: "never",
        },
      ],
      "@typescript-eslint/explicit-function-return-type": [
        "error",
        {
          allowExpressions: true,
          allowHigherOrderFunctions: true,
          allowTypedFunctionExpressions: true,
        },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "func-style": [
        "error",
        "declaration",
        {
          allowArrowFunctions: true,
          allowTypeAnnotation: true,
        },
      ],
    },
  },
);
