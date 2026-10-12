// Child WebViews have a separate DOM event loop from the Desktop shell.
// Capture before ChatGPT's own shortcut handlers can open its search UI.
(() => {
  // WebView2 may inject into same-origin child frames as well as the top page.
  if (location.origin !== "https://chatgpt.com") return;
  if (window.__codemcpCommandShortcutGuard) return;
  Object.defineProperty(window, "__codemcpCommandShortcutGuard", { value: true });
  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key?.toLowerCase() !== "k") return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
})();
