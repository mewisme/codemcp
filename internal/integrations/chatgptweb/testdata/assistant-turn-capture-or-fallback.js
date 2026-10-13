/*
 * OFFLINE FIXTURE ONLY. Never run this expression on a signed-in browser:
 * true Windows OS clipboard isolation and real ChatGPT Copy remain unproven.
 * A flag and CDP permission check are NOT proof of clipboard safety.
 */
(async () => {
  if (globalThis.__codemcpOfflineTurnCopyFixture !== true) {
    return { status: "disabled", reason: "offline_fixture_only" };
  }
  if (location.origin !== "https://chatgpt.com") {
    return { status: "disabled", reason: "unexpected_origin" };
  }

  const visible = (el) => Boolean(el?.isConnected && el.getClientRects().length);
  const wrappers = [...document.querySelectorAll(
    '[data-turn-key], [data-testid^="conversation-turn-"]'
  )].filter(visible);
  const isAssistant = (turn) =>
    turn.getAttribute("data-turn") === "assistant" ||
    turn.getAttribute("data-message-author-role") === "assistant" ||
    turn.querySelector('[data-conversation-role="assistant"],[data-message-author-role="assistant"]') !== null;
  const assistants = wrappers.filter(isAssistant).filter(
    (turn) => !wrappers.some((other) => other !== turn && other.contains(turn) && isAssistant(other))
  );
  const latest = assistants.at(-1);
  const fallbackText = latest
    ? (latest.querySelector(
        '[data-markdown-text-style="assistant-message"], .markdown, article'
      )?.innerText || "").trim()
    : "";
  const fallback = (reason) => ({
    status: "fallback", format: "plaintext", text: fallbackText, reason,
  });

  if (globalThis.__codemcpOfflineFinalTurnProven !== true) {
    return fallback("final_turn_not_proven");
  }
  const expectedKey = globalThis.__codemcpOfflineExpectedTurnKey;
  if (!latest || typeof expectedKey !== "string" || !expectedKey ||
      latest.getAttribute("data-turn-key") !== expectedKey ||
      assistants.filter((turn) => turn.getAttribute("data-turn-key") === expectedKey).length !== 1) {
    return fallback("latest_assistant_turn_not_bound");
  }
  const buttons = [...latest.querySelectorAll(
    '.turn-action-controls button[aria-label="Copy"], .turn-action-controls button[data-testid="copy-turn-action-button"]'
  )].filter(visible).filter((button) =>
    button.getAttribute("aria-label") === "Copy" &&
    button.closest(".turn-action-controls")?.closest(
      '[data-turn-key],[data-testid^="conversation-turn-"]'
    ) === latest
  );
  if (buttons.length !== 1 || buttons[0].disabled ||
      buttons[0].getAttribute("aria-disabled") === "true") {
    return fallback("ambiguous_or_disabled_turn_copy");
  }

  const captured = globalThis.__offlineCapturedMarkdown;
  if (!Array.isArray(captured) ||
      captured.length !== 0 ||
      typeof globalThis.__offlineCopyWriter !== "function" ||
      typeof globalThis.__offlineCopyItems !== "function" ||
      navigator.clipboard?.writeText !== globalThis.__offlineCopyWriter ||
      navigator.clipboard?.write !== globalThis.__offlineCopyItems ||
      document.execCommand !== globalThis.__offlineExecCommand) {
    return fallback("interceptor_not_ready");
  }
  try {
    const permission = (await navigator.permissions.query({
      name: "clipboard-write"
    })).state;
    if (permission !== "denied") return fallback("native_write_not_denied");
  } catch {
    return fallback("permission_unverified");
  }

  try {
    // Fixture-only click; no live ChatGPT agent may call this function.
    buttons[0].click();
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (captured.length !== 1 || typeof captured[0] !== "string" ||
        !captured[0].trim() ||
        new TextEncoder().encode(captured[0]).length > 256 * 1024) {
      return fallback("copy_capture_missing_or_invalid");
    }
    if (latest !== assistants.at(-1) ||
        latest.getAttribute("data-turn-key") !== expectedKey ||
        !buttons[0].isConnected) {
      return fallback("turn_changed_after_click");
    }
    return {
      status: "captured_fixture_only", format: "markdown", text: captured[0],
    };
  } catch {
    return fallback("copy_handler_failed");
  }
})()
