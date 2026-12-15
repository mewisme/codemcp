//! Every CSS selector the Claude Web adapter relies on, in one place.
//!
//! VERIFIED on the live site (new-chat page, read-only inspection): the composer, the attach (`+`) control, the
//! `+` menu and its `Plugins` entry, the send button, the model selector and its menu, the incognito frame.
//!
//! UNVERIFIED (conversation turns and permission prompts need a sent message and a connected connector, which a
//! read-only inspection cannot produce): [`USER_TURN`], [`ASSISTANT_TURN`], [`ANSWER`], [`COMPLETION_ACTION`],
//! [`STOP_BUTTON`], [`TOOL_MARKER`], [`APPROVAL_SCOPE`], and the shape of a connector row inside the `Plugins`
//! submenu. Each of them fails closed when it does not match.

/// The prompt composer (visible contenteditable). VERIFIED.
pub const COMPOSER: &str =
    r#"[data-testid="chat-input"], fieldset div.ProseMirror[contenteditable="true"]"#;
/// The `+` control that opens the add menu (files, plugins/connectors, web search). VERIFIED.
pub const ATTACH: &str = r#"[data-testid="chat-input-attach"]"#;
/// The `Plugins` entry of the add menu, whose submenu lists the connectors. VERIFIED.
pub const PLUGINS: &str = r#"[data-testid="add-menu-plugins"]"#;
/// The Send button inside the composer's fieldset. VERIFIED (`aria-label="Send message"`, disabled while empty).
pub const SEND_BUTTON: &str = r#"[data-testid="chat-input-send"]"#;
/// The Stop button, present exactly while a response is generating. UNVERIFIED.
pub const STOP_BUTTON: &str =
    r#"button[aria-label="Stop response"], [data-testid="stop-button"], button[aria-label="Stop"]"#;
/// The model selector button (its `aria-label` reads `Model: <name> <effort>`). VERIFIED.
pub const MODEL_BUTTON: &str = r#"[data-testid="model-selector-dropdown"]"#;
/// The frame shown in an incognito chat (together with an `Exit incognito` button). VERIFIED.
pub const INCOGNITO: &str = r#"[data-testid="incognito-frame"]"#;
/// A user message. UNVERIFIED.
pub const USER_TURN: &str = r#"[data-testid="user-message"]"#;
/// An assistant message container (carries `data-is-streaming`). UNVERIFIED.
pub const ASSISTANT_TURN: &str = r#"[data-is-streaming]"#;
/// The rendered answer inside an assistant message. UNVERIFIED.
pub const ANSWER: &str = r#".font-claude-response, .font-claude-message, .standard-markdown"#;
/// A control shown after a completed assistant message. UNVERIFIED.
pub const COMPLETION_ACTION: &str =
    r#"[data-testid="action-bar-copy"], [data-testid="action-bar-retry"]"#;
/// A tool-use block inside the assistant message. UNVERIFIED.
pub const TOOL_MARKER: &str =
    r#"[data-testid*="tool-use"], [data-testid*="tool-call"], [data-tool-call-id]"#;
/// Where a provider permission prompt may appear (dialogs and the latest assistant message). UNVERIFIED.
pub const APPROVAL_SCOPE: &str = r#"[role="dialog"], [role="alertdialog"], [data-testid*="permission"], [data-testid*="approval"]"#;
/// Notices that report limits and errors. The composer notice slot is VERIFIED to exist; the rest are UNVERIFIED.
pub const ALERTS: &str = r#"[role="alert"], [role="dialog"], [role="alertdialog"], [data-testid="hub-composer-notices"]"#;
