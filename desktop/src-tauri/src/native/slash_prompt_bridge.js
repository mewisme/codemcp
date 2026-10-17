// A primary-only, opt-in ChatGPT composer enhancement. It never sends a
// message, calls a runtime, or reads conversation content. Only the exact
// slash token typed by the user is exposed to the trusted Desktop host.
(() => {
  if (window !== window.top || location.origin !== "https://chatgpt.com") return;
  if (window.__codemcpSlashPromptBridge) return;

  const allowed = new Set();
  const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  // ChatGPT's own and CodeMCP's built-in slash commands take priority.
  // Keep this fail-closed even if a saved Prompt happens to share the name.
  const reserved = new Set([
    "plan", "create-plan", "skill", "create-skill", "rule",
    "create-rule", "fanout", "search", "image", "images",
    "canvas", "agent", "agents", "deep-research", "research",
    "study", "help", "browse", "code", "think", "reason",
  ]);
  const selectors = [
    '#prompt-textarea[contenteditable="true"]',
    '[data-testid="prompt-textarea"][contenteditable="true"]',
    '#prompt-textarea [contenteditable="true"]',
    '[data-testid="prompt-textarea"] [contenteditable="true"]',
    'form [data-testid="composer-input"][contenteditable="true"]',
    'form [role="textbox"][contenteditable="true"]',
    'textarea#prompt-textarea',
    'textarea[data-testid="prompt-textarea"]',
  ];
  let pending = "";
  let waiting = "";
  let popup = null;

  function editorFor(element) {
    if (!element || !(element instanceof Element)) return null;
    return selectors.map((selector) =>
      element.matches(selector) ? element : element.closest(selector)
    ).find(Boolean) || null;
  }

  function currentEditor() {
    return selectors.map((selector) => document.querySelector(selector)).find(Boolean) || null;
  }

  function valueOf(editor) {
    return editor instanceof HTMLTextAreaElement ? editor.value : editor?.textContent || "";
  }

  function token(editor) {
    if (!editor) return null;
    const content = valueOf(editor).trim();
    if (content.length < 2 || content.length > 73 || !content.startsWith("/")) return null;
    const name = content.slice(1);
    return validName.test(name) ? name : null;
  }

  function removePopup() {
    popup?.remove();
    popup = null;
  }

  function showSuggestions(editor) {
    if (!editor || !allowed.size || waiting) return removePopup();
    const prefix = token(editor);
    if (!prefix || reserved.has(prefix)) return removePopup();
    const names = Array.from(allowed)
      .filter((name) => name.startsWith(prefix))
      .slice(0, 8);
    if (!names.length) return removePopup();
    if (!popup || !popup.isConnected) {
      popup = document.createElement("div");
      popup.id = "codemcp-primary-prompt-autocomplete";
      Object.assign(popup.style, {
        position: "fixed", zIndex: "2147483646", width: "min(350px, 85vw)",
        maxHeight: "220px", overflowY: "auto", borderRadius: "12px",
        background: "var(--main-surface-primary, #262626)",
        color: "var(--text-primary, #fff)",
        border: "1px solid var(--border-light, #555)",
        boxShadow: "0 12px 32px rgba(0,0,0,.28)",
        padding: "5px", font: "13px system-ui, sans-serif",
      });
      document.body.appendChild(popup);
    }
    const rect = editor.getBoundingClientRect();
    const height = Math.min(names.length * 34 + 10, 220);
    popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - 360)) + "px";
    popup.style.top = (rect.top > height + 12
      ? rect.top - height - 8
      : Math.min(innerHeight - height - 8, rect.bottom + 8)) + "px";
    popup.replaceChildren();
    const heading = document.createElement("div");
    heading.textContent = "CodeMCP Prompts · Space to expand exact name";
    Object.assign(heading.style, {
      color: "var(--text-secondary, #aaa)", padding: "5px 8px",
      fontSize: "11px",
    });
    popup.appendChild(heading);
    for (const name of names) {
      const entry = document.createElement("button");
      entry.type = "button";
      entry.textContent = "/" + name;
      entry.setAttribute("data-codemcp-prompt", name);
      Object.assign(entry.style, {
        display: "block", width: "100%", textAlign: "left",
        padding: "7px 9px", borderRadius: "7px",
        background: "transparent", color: "inherit", cursor: "pointer",
      });
      entry.addEventListener("mousedown", (event) => event.preventDefault());
      entry.addEventListener("click", (event) => {
        event.preventDefault();
        if (queueName(name, editor)) removePopup();
      });
      popup.appendChild(entry);
    }
  }

  function queueName(name, editor) {
    if (!allowed.has(name) || reserved.has(name) || waiting) return false;
    if (token(editor) !== name) return false;
    waiting = name;
    pending = name;
    removePopup();
    return true;
  }

  // Do not replace ProseMirror's DOM directly. This must go through an editor
  // input transaction; otherwise React/ProseMirror may undo the substitution.
  function insert(editor, text) {
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype, "value"
      )?.set;
      if (!setter) return false;
      setter.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.setSelectionRange(text.length, text.length);
      return true;
    }
    if (!editor.isContentEditable || typeof document.execCommand !== "function") return false;
    const selection = getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand("insertText", false, text) === true;
  }

  // Dialog-selected Prompts append to the current draft. Never replace a
  // draft, dispatch Enter, or click ChatGPT's submit button.
  function inject(text) {
    if (typeof text !== "string" || !text.trim() || text.length > 65536) return false;
    const editor = currentEditor();
    if (!editor) return false;
    const current = valueOf(editor);
    const addition = (current && !current.endsWith("\n") ? "\n\n" : "") + text;
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setter) return false;
      setter.call(editor, current + addition);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.setSelectionRange(editor.value.length, editor.value.length);
      return true;
    }
    if (!editor.isContentEditable || typeof document.execCommand !== "function") return false;
    const selection = getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand("insertText", false, addition) === true;
  }

  function keydown(event) {
    const editor = editorFor(event.target);
    if (!editor || !event.isTrusted || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") return removePopup();
    if (event.key === "Enter" && waiting && token(editor) === waiting) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.key !== " " || event.repeat || event.ctrlKey || event.altKey ||
        event.metaKey || event.shiftKey || event.defaultPrevented) return;
    const name = token(editor);
    if (name && queueName(name, editor)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  document.addEventListener("keydown", keydown, true);
  document.addEventListener("input", (event) => {
    const editor = editorFor(event.target);
    if (!editor) return;
    if (waiting && token(editor) !== waiting) {
      waiting = "";
      pending = "";
    }
    showSuggestions(editor);
  }, true);
  document.addEventListener("focusout", (event) => {
    if (editorFor(event.target)) removePopup();
  }, true);
  document.addEventListener("scroll", () => removePopup(), true);
  window.addEventListener("resize", removePopup);

  window.__codemcpSlashPromptBridge = Object.freeze({
    inject,
    configure(names) {
      if (!Array.isArray(names) || names.length > 128) return false;
      const next = new Set();
      for (const name of names) {
        if (typeof name !== "string" || name.length > 72 || !validName.test(name)) return false;
        if (!reserved.has(name)) next.add(name);
      }
      allowed.clear();
      for (const name of next) allowed.add(name);
      if (waiting && !allowed.has(waiting)) { waiting = ""; pending = ""; }
      showSuggestions(currentEditor());
      return true;
    },
    take() {
      const name = pending;
      pending = "";
      return name || null;
    },
    apply(name, text) {
      if (!allowed.has(name) || waiting !== name) return false;
      waiting = "";
      if (typeof text !== "string" || !text.trim() || text.length > 65536) return false;
      const editor = currentEditor();
      if (!editor || token(editor) !== name) return false;
      const success = insert(editor, text);
      removePopup();
      return success;
    },
    fail(name) {
      if (waiting === name) waiting = "";
      removePopup();
      return true;
    },
  });
})();
