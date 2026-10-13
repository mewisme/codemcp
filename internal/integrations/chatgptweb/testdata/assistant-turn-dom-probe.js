/*
 * Read-only CDP structure probe. Returns counts and booleans, never message
 * content, conversation IDs, URLs or clipboard data. It never clicks Copy.
 * The driver still owns accepted-turn and generation/completion proof.
 */
(() => {
  if (location.origin !== "https://chatgpt.com") {
    return { status: "unexpected_origin" };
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
  const controls = (turn) => [...turn.querySelectorAll(
    '.turn-action-controls button[aria-label="Copy"],.turn-action-controls button[data-testid="copy-turn-action-button"]'
  )].filter(visible).filter((button) =>
    button.getAttribute("aria-label") === "Copy" &&
    button.closest(".turn-action-controls")?.closest('[data-turn-key],[data-testid^="conversation-turn-"]') === turn
  );
  const allCopy = [...document.querySelectorAll('button[aria-label="Copy"]')].filter(visible);
  const latestActions = latest ? controls(latest) : [];
  return {
    status: "observed",
    wrapperCount: wrappers.length,
    assistantTurnCount: assistants.length,
    latestTurnHasKey: Boolean(latest?.getAttribute("data-turn-key")),
    latestTurnHasActionBar: Boolean(latest?.querySelector(".turn-action-controls")),
    latestBottomCopyCount: latestActions.length,
    latestEnabledCopyCount: latestActions.filter((button) =>
      !button.disabled && button.getAttribute("aria-disabled") !== "true"
    ).length,
    globalCopyCount: allCopy.length,
    previousAssistantCopyCount: assistants.slice(0, -1).reduce(
      (count, turn) => count + controls(turn).length, 0
    ),
    nonTurnCopyCount: allCopy.filter((button) =>
      !assistants.some((turn) => controls(turn).includes(button))
    ).length,
    // Never claim completion from button presence alone.
    generationProven: false,
  };
})()
