// Primary ChatGPT WebView only. This does not execute any Prompt or expose
// Desktop APIs to the page. The native host only opens a confirmation UI.
(() => {
  if (window !== window.top || location.origin !== "https://chatgpt.com") return;
  if (window.__codemcpSlashPromptBridge) return;

  const allowed = new Set();
  const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  const selectors = [
    '#prompt-textarea[contenteditable="true"]',
    '[data-testid="prompt-textarea"][contenteditable="true"]',
    'textarea#prompt-textarea',
  ];
  let last = "";
  let lastAt = 0;
  let pending = "";

  function editorFor(element) {
    if (!element || !(element instanceof Element)) return null;
    for (const selector of selectors) {
      const editor = element.matches(selector) ? element : element.closest(selector);
      if (editor) return editor;
    }
    return null;
  }

  function nameFor(editor) {
    if (!editor || !allowed.size) return "";
    const content = (editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent || "").trim();
    if (content.length < 2 || content.length > 80 || content[0] !== "/") return "";
    const name = content.slice(1);
    return validName.test(name) && allowed.has(name) ? name : "";
  }

  function emit(name, event) {
    if (!name || !event.isTrusted || event.defaultPrevented) return false;
    const now = Date.now();
    event.preventDefault();
    event.stopImmediatePropagation();
    if (last === name && now - lastAt < 800) return true;
    last = name;
    lastAt = now;
    // Read by the trusted Tauri shell through the existing primary-only
    // native evaluation path. No third-party page-to-shell IPC authority.
    pending = name;
    return true;
  }

  function keydown(event) {
    if (event.key !== "Enter" || event.repeat || event.shiftKey || event.ctrlKey ||
        event.altKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
    const editor = editorFor(event.target);
    const name = nameFor(editor);
    if (name) emit(name, event);
  }

  function formEditor(form) {
    if (!(form instanceof Element)) return null;
    for (const selector of selectors) {
      const editor = form.querySelector(selector);
      if (editor) return editor;
    }
    return null;
  }

  function click(event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"]');
    if (!button || button.disabled) return;
    const form = button.closest("form");
    const name = nameFor(formEditor(form));
    if (name) emit(name, event);
  }

  function submit(event) {
    const name = nameFor(formEditor(event.target));
    if (name) emit(name, event);
  }

  document.addEventListener("keydown", keydown, true);
  document.addEventListener("click", click, true);
  document.addEventListener("submit", submit, true);

  window.__codemcpSlashPromptBridge = Object.freeze({
    configure(names) {
      if (!Array.isArray(names) || names.length > 128) return false;
      allowed.clear();
      for (const value of names) {
        if (typeof value === "string" && validName.test(value) && value.length <= 72)
          allowed.add(value);
      }
      return true;
    },
    take() {
      const value = pending;
      pending = "";
      return value || null;
    },
  });
})();
