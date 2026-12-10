import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/dist-types/**", "**/node_modules/**", "**/target/**", "spikes/**", "crates/browser/src/chatgpt/js/**", ".local/**", "**/.vscode-test/**", "**/bin/**", "**/native/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      eqeqeq: "error",
      "no-console": "error",
    },
  },
  { files: ["scripts/**/*.mjs", "integration-tests/**/*.{js,cjs,mjs}"], languageOptions: { globals: { process: "readonly", console: "readonly", Buffer: "readonly", setTimeout: "readonly", clearTimeout: "readonly", URL: "readonly", URLSearchParams: "readonly", WebSocket: "readonly", require: "readonly", module: "readonly", __dirname: "readonly", exports: "writable" } }, rules: { "no-console": "off", "@typescript-eslint/no-require-imports": "off" } },
);
