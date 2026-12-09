//! Every CSS selector the ChatGPT Web driver relies on, in one place. They were tuned against the live site and WILL
//! need re-tuning when ChatGPT's UI changes; nothing outside this module and `dom.rs` knows the page structure.

/// The prompt composer (visible contenteditable).
pub const COMPOSER: &str = r#"[data-testid="prompt-textarea"], #prompt-textarea, [contenteditable="true"][data-lexical-editor="true"], form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]"#;
/// The model / reasoning-effort trigger inside the composer form.
pub const EFFORT_CONTROL: &str = r#"button[aria-haspopup="menu"][data-tone="neutral"], button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"], button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]"#;
/// The opened model / effort menu.
pub const EFFORT_MENU: &str =
    r#"[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"]"#;
/// One row of the menu.
pub const EFFORT_ITEM: &str = r#"[role="menuitemradio"]"#;
/// Container of the effort slider.
pub const EFFORT_SLIDER_CONTAINER: &str =
    "[data-model-reasoning-effort-slider], [data-model-picker-power-slider]";
/// The Send button inside the composer form.
pub const SEND_BUTTON: &str = r#"[data-testid="send-button"], button[type="submit"]"#;
/// The Stop button, present exactly while a response is generating.
pub const STOP_BUTTON: &str = r#"[data-testid="stop-button"], form[data-chatgpt-composer] button[type="button"][aria-label="Stop"]"#;
/// A completion action shown after a finished assistant turn (the proof that the answer is final).
pub const COMPLETION_ACTION: &str = r#"button[data-testid="copy-turn-action-button"], [data-turn-key] .turn-action-controls button"#;
/// Assistant turn containers.
pub const ASSISTANT_TURN: &str = r#"[data-testid^="conversation-turn-"][data-turn="assistant"]:not([data-turn-key] *), [data-testid^="conversation-turn-"][data-message-author-role="assistant"]:not([data-turn-key] *), [data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"]):not([data-turn-key] *), [data-turn-key]:has([data-conversation-role="assistant"], [data-chatgpt-agent-turn-start])"#;
/// User turn containers.
pub const USER_TURN: &str = r#"[data-testid^="conversation-turn-"][data-turn="user"]:not([data-turn-key] *), [data-testid^="conversation-turn-"][data-message-author-role="user"]:not([data-turn-key] *), [data-testid^="conversation-turn-"]:has([data-message-author-role="user"]):not([data-turn-key] *), [data-turn-key]:has([data-user-message-bubble])"#;
/// A structured connector mention (chip) inside the composer: the live site renders
/// `<span app-mention-display-name app-mention-path data-prompt-link-href ...>`.
pub const CONNECTOR_MENTION: &str =
    "[app-mention-display-name], [app-mention-path], [data-prompt-link-href]";
