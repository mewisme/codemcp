//! Every CSS selector the Gemini Web adapter relies on, in one place.
//!
//! The persistent development profile was NOT signed in to Google when this adapter was written, so only the guest
//! (signed-out) page of gemini.google.com/app was inspected, read-only. Marked VERIFIED below means "seen on that
//! guest page"; everything that exists only for a signed-in account or after a message is sent is UNVERIFIED and was
//! built from public knowledge of the page. Every uncertain step fails closed with a specific error.

/// The prompt composer. VERIFIED on the guest page (`aria-label="Enter a prompt for Gemini"`, inside `rich-textarea`).
pub const COMPOSER: &str = r#"rich-textarea div[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"][aria-label^="Enter a prompt"]"#;
/// A sign-in link (present for a signed-out visitor). VERIFIED on the guest page.
pub const SIGN_IN: &str = r#"a[href*="accounts.google.com/ServiceLogin"]"#;
/// The signed-in account control. UNVERIFIED (the guest page has a `Sign in` link in its place).
pub const ACCOUNT: &str =
    r#"a[href*="accounts.google.com/SignOutOptions"], a[aria-label^="Google Account"]"#;
/// The Send button. UNVERIFIED (it appears once the composer has text).
pub const SEND_BUTTON: &str = r#"button.send-button, button[aria-label="Send message"]"#;
/// The Stop button, present exactly while a response is generating. UNVERIFIED.
pub const STOP_BUTTON: &str =
    r#"button.stop, button[aria-label="Stop response"], button[aria-label="Stop generating"]"#;
/// The mode picker button (`aria-label="Open mode picker, currently Auto"`). VERIFIED on the guest page.
pub const MODE_BUTTON: &str = r#"[data-test-id="bard-mode-menu-button"]"#;
/// One row of the opened mode menu. UNVERIFIED.
pub const MODE_ITEM: &str = r#"[role="menuitemradio"], [role="menuitem"], [role="option"]"#;
/// A user turn. UNVERIFIED.
pub const USER_TURN: &str = "user-query";
/// An assistant turn. UNVERIFIED.
pub const ASSISTANT_TURN: &str = "model-response";
/// The rendered answer inside an assistant turn. UNVERIFIED.
pub const ANSWER: &str = r#"message-content .markdown, .model-response-text, message-content"#;
/// A control shown after a completed assistant turn. UNVERIFIED.
pub const COMPLETION_ACTION: &str = r#"[data-test-id="copy-button"], button[aria-label="Copy"], button[aria-label="Copy response"], message-actions"#;
/// A tool/extension activity marker inside the assistant turn. UNVERIFIED.
pub const TOOL_MARKER: &str =
    r#"[data-test-id*="tool"], [data-test-id*="extension"], [class*="tool-call"]"#;
/// Where a confirmation prompt may appear (dialogs and the latest assistant turn). UNVERIFIED.
pub const APPROVAL_SCOPE: &str = r#"[role="dialog"], [role="alertdialog"], [data-test-id*="confirm"], [data-test-id*="permission"]"#;
/// Notices that report limits and errors. UNVERIFIED.
pub const ALERTS: &str =
    r#"[role="alert"], [role="dialog"], [role="alertdialog"], snack-bar-container, .error-message"#;
/// A structured mention of an app inside the composer: an inline non-editable chip. UNVERIFIED.
pub const MENTION: &str = r#"[contenteditable="false"], [data-mention], [class*="mention" i]"#;
/// The floating list of apps shown after typing `@`. UNVERIFIED.
pub const MENTION_LIST: &str = r#"[role="listbox"], [role="menu"]"#;
/// One entry of that list. UNVERIFIED.
pub const MENTION_ENTRY: &str = r#"[role="option"], [role="menuitem"]"#;
