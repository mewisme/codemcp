//! Every CSS selector the Gemini Web adapter relies on, in one place.
//!
//! Tuned against the live, signed-in page (the "Neon" web client: a Lexical composer, atomic CSS classes, `data-test-id`
//! hooks). VERIFIED means "seen on that page": the composer, the account control, the `@` list, the connector chip, the
//! send and stop buttons, the turn markup and the connector error state. Still UNVERIFIED: the confirmation prompt for
//! write actions and anything that only exists for another account type. Where the page changed over time the older
//! selector stays as an alternative. Every uncertain step fails closed with a specific error.

/// The prompt composer. VERIFIED (`div[role=textbox][data-test-id=prompt-input][aria-label="Ask Gemini"]`); the older
/// `rich-textarea` markup is kept as an alternative.
pub const COMPOSER: &str = r#"div[role="textbox"][contenteditable="true"][data-test-id="prompt-input"], rich-textarea div[role="textbox"][contenteditable="true"]"#;
/// A sign-in link (present for a signed-out visitor). VERIFIED on the guest page.
pub const SIGN_IN: &str = r#"a[href*="accounts.google.com/ServiceLogin"]"#;
/// The signed-in account control. VERIFIED (a `SignOutOptions` link labelled `Google Account: ...`; the label is never read).
pub const ACCOUNT: &str = r#"a[href*="accounts.google.com/SignOutOptions"]"#;
/// The Send button. VERIFIED (`button[data-test-id=send-button][aria-label="Send message"]`, enabled once the composer has text).
pub const SEND_BUTTON: &str = r#"button[data-test-id="send-button"], button.send-button"#;
/// The Stop button, present exactly while a response is generating. VERIFIED (`data-test-id=stop-button`, `aria-label="Stop response"`).
pub const STOP_BUTTON: &str = r#"button[data-test-id="stop-button"], button.stop"#;
/// The model picker button (`aria-label="Selected model: Neon"`). VERIFIED.
pub const MODE_BUTTON: &str = r#"[data-test-id="bard-mode-menu-button"]"#;
/// One row of the opened model menu (`menuitemradio` rows such as `Deeper analysis 4 Neon`). VERIFIED.
pub const MODE_ITEM: &str = r#"[role="menuitemradio"], [role="menuitem"], [role="option"]"#;
/// A user turn. VERIFIED (`section[data-test-id=user-query]`); the older custom element is kept.
pub const USER_TURN: &str = r#"[data-test-id="user-query"], user-query"#;
/// An assistant turn. VERIFIED (`section[data-test-id=model-response]`); the older custom element is kept.
pub const ASSISTANT_TURN: &str = r#"[data-test-id="model-response"], model-response"#;
/// The rendered answer inside an assistant turn: the first block of the turn (the second is the response toolbar).
/// VERIFIED. While the turn is still working the same block holds a `role=status` line, which the script strips.
pub const ANSWER: &str = r#"[data-test-id="model-response"] > div:first-child, message-content .markdown, .model-response-text, message-content"#;
/// A control shown once an assistant turn is complete: the response toolbar. VERIFIED.
pub const COMPLETION_ACTION: &str = r#"[data-test-id="model-response"] [role="toolbar"], [data-test-id="copy-button"], message-actions"#;
/// The tool/connector activity line inside the working assistant turn (`role=status`, text `Thinking…` or the
/// connector's name). VERIFIED.
pub const TOOL_MARKER: &str = r#"[role="status"]"#;
/// The button Gemini offers when a connector call failed. VERIFIED (it is only DETECTED, never clicked).
pub const RETRY_WITHOUT_APPS: &str = r#"[data-test-id="retry-without-tools-button"]"#;
/// Where a confirmation prompt may appear (dialogs and the latest assistant turn). UNVERIFIED.
pub const APPROVAL_SCOPE: &str = r#"[role="dialog"], [role="alertdialog"], [data-test-id*="confirm"], [data-test-id*="permission"]"#;
/// Notices that report limits and errors. UNVERIFIED.
pub const ALERTS: &str =
    r#"[role="alert"], [role="dialog"], [role="alertdialog"], snack-bar-container, .error-message"#;
/// A structured mention of an app inside the composer (`span[data-at-mention-chip=true]`). VERIFIED.
pub const MENTION: &str = r#"[data-at-mention-chip="true"]"#;
/// The floating list of apps shown after typing `@` (`div[role=menu][aria-label=Mentions]`). VERIFIED.
pub const MENTION_LIST: &str = r#"[role="menu"]:has([role="menuitem"][id^="at-mentions"])"#;
/// One entry of that list (`button[role=menuitem][id^=at-mentions-v2-item-]`, `aria-label` = the app's name). VERIFIED.
pub const MENTION_ENTRY: &str = r#"[role="menuitem"][id^="at-mentions"]"#;
