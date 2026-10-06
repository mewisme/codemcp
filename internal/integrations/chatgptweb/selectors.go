package chatgptweb

const (
	ComposerSelector         = "[data-testid=\"prompt-textarea\"], #prompt-textarea, [contenteditable=\"true\"][data-lexical-editor=\"true\"], form[data-chatgpt-composer] [data-composer-markdown][contenteditable=\"true\"][role=\"textbox\"]"
	ModelControlSelector     = "button[data-testid=\"model-switcher-dropdown-button\"][aria-haspopup=\"menu\"], button[aria-haspopup=\"menu\"][data-tone=\"neutral\"]"
	ModelMenuSelector        = "[data-testid=\"composer-intelligence-picker-content\"], [role=\"menu\"], [role=\"group\"]"
	ModelItemSelector        = "[role=\"menuitemradio\"]"
	SendButtonSelector       = "[data-testid=\"send-button\"], button[type=\"submit\"]"
	StopButtonSelector       = "[data-testid=\"stop-button\"], form[data-chatgpt-composer] button[type=\"button\"][aria-label=\"Stop\"]"
	CompletionActionSelector = "button[data-testid=\"copy-turn-action-button\"], [data-turn-key] .turn-action-controls button"
	AssistantTurnSelector    = "[data-testid^=\"conversation-turn-\"][data-turn=\"assistant\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"][data-message-author-role=\"assistant\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"]:has([data-message-author-role=\"assistant\"]):not([data-turn-key] *), [data-turn-key]:has([data-conversation-role=\"assistant\"], [data-chatgpt-agent-turn-start])"
	UserTurnSelector         = "[data-testid^=\"conversation-turn-\"][data-turn=\"user\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"][data-message-author-role=\"user\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"]:has([data-message-author-role=\"user\"]):not([data-turn-key] *), [data-turn-key]:has([data-user-message-bubble])"
	ConnectorMentionSelector = "[data-id^=\"plugin:\"][data-keyword], [app-mention-display-name]"
)
