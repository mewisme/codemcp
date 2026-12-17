import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/dist-types/**", "**/node_modules/**", "**/target/**", "crates/web-agent/src/sites/*/js/**", "crates/web-agent/src/sites/*.js", ".local/**", "**/.vscode-test/**", "**/bin/**", "**/native/**"] },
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
  // Vendored shadcn / Dice UI / registry source (see docs/development/webview-components.md): kept close to upstream, so only the rules it cannot satisfy are relaxed.
  { files: ["extensions/codemcp/src/components/**", "extensions/codemcp/src/lib/data-table-*.ts", "extensions/codemcp/src/lib/headless.ts"], rules: { eqeqeq: ["error", "always", { null: "ignore" }], "@typescript-eslint/no-unused-vars": "off", "@typescript-eslint/no-empty-object-type": "off", "no-console": "off" } },
  { files: ["scripts/**/*.mjs", "integration-tests/**/*.{js,cjs,mjs}"], languageOptions: { globals: { process: "readonly", console: "readonly", Buffer: "readonly", setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", AbortSignal: "readonly", URL: "readonly", URLSearchParams: "readonly", WebSocket: "readonly", require: "readonly", module: "readonly", __dirname: "readonly", exports: "writable" } }, rules: { "no-console": "off", "@typescript-eslint/no-require-imports": "off" } },
);
