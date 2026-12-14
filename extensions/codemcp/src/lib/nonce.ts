/**
 * The nonce the host gave this page's scripts. The Control Center's CSP allows inline `<style>` elements only with it, so a
 * library that injects a style element is handed the nonce instead of the policy being loosened: Radix ScrollArea takes it as a
 * prop (`cspNonce`), and react-remove-scroll-bar (the scroll lock of every modal Radix layer: Select, Dropdown, Dialog) reads
 * the webpack convention `__webpack_nonce__`, which is set here once.
 */
export const cspNonce: string | undefined = (() => {
  const n = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  return n !== undefined && n !== "" ? n : undefined;
})();

if (cspNonce !== undefined) (globalThis as { __webpack_nonce__?: string }).__webpack_nonce__ = cspNonce;
