package chatgptweb

const (
	ComposerSelector            = "[data-testid=\"prompt-textarea\"], #prompt-textarea, [contenteditable=\"true\"][data-lexical-editor=\"true\"], form[data-chatgpt-composer] [data-composer-markdown][contenteditable=\"true\"][role=\"textbox\"], form [contenteditable=\"true\"][role=\"textbox\"]"
	ModelControlSelector        = "button[data-testid=\"model-switcher-dropdown-button\"], button[aria-label=\"Select ChatGPT model\"], button[data-testid=\"composer-intelligence-picker-trigger\"], button[data-testid=\"composer-intelligence-picker-button\"], button[aria-haspopup=\"menu\"][data-tone=\"neutral\"]"
	ModelMenuSelector           = "[data-testid=\"composer-intelligence-picker-content\"], [role=\"menu\"], [data-model-picker-view]"
	ModelItemSelector           = "[role=\"menuitemradio\"]"
	ModelViewToggleSelector     = "[data-model-picker-view-toggle], [role=\"menuitem\"][aria-haspopup=\"menu\"], [role=\"menuitem\"][aria-expanded]"
	ThinkControlSelector        = "button[aria-label=\"Think\"], button[data-testid=\"think-button\"], button[aria-pressed]"
	EffortSliderSelector        = "[data-model-picker-power-slider] [role=\"slider\"], [role=\"slider\"][aria-valuenow]"
	SendButtonSelector          = "[data-testid=\"send-button\"], button[type=\"submit\"]"
	StopButtonSelector          = "[data-testid=\"stop-button\"], form button[type=\"button\"][aria-label=\"Stop\"], form button[aria-label=\"Stop\"]"
	CompletionActionSelector    = ".turn-action-controls"
	AssistantTurnSelector       = "[data-testid^=\"conversation-turn-\"][data-turn=\"assistant\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"][data-message-author-role=\"assistant\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"]:has([data-message-author-role=\"assistant\"]):not([data-turn-key] *), [data-turn-key]:has([data-conversation-role=\"assistant\"], [data-chatgpt-agent-turn-start])"
	UserTurnSelector            = "[data-testid^=\"conversation-turn-\"][data-turn=\"user\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"][data-message-author-role=\"user\"]:not([data-turn-key] *), [data-testid^=\"conversation-turn-\"]:has([data-message-author-role=\"user\"]):not([data-turn-key] *), [data-turn-key]:has([data-user-message-bubble])"
	ModernUserUnitSelector      = "main [data-turn-key] [data-content-search-unit-key$=\":user\"]"
	ModernAssistantUnitSelector = "main [data-turn-key] [data-content-search-unit-key$=\":assistant\"]"
	ConnectorMentionSelector    = "[data-id^=\"plugin:\"][data-keyword], [app-mention-display-name]"
)
