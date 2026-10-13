package chatgptweb

import (
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

const (
	TemporaryChatURL      = "https://chatgpt.com/?temporary-chat=true"
	DesktopHomeURL        = "https://chatgpt.com/"
	AuthMarkerVersion     = 1
	DefaultMaxPromptBytes = 256 * 1024
)

type State string

const (
	StateDisabled             State = "disabled"
	StateBrowserUnavailable   State = "browser_unavailable"
	StateNeedsLogin           State = "needs_login"
	StateConnectorUnavailable State = "connector_unavailable"
	StateReady                State = "ready"
	StateDegraded             State = "degraded"
)

type AuthEvidence struct {
	OriginOK      bool           `json:"origin_ok"`
	TemporaryChat bool           `json:"temporary_chat"`
	Authenticated bool           `json:"authenticated"`
	Composer      bool           `json:"composer"`
	Account       AccountSummary `json:"account,omitempty"`
}

func (evidence AuthEvidence) Ready() bool {
	return evidence.OriginOK && evidence.TemporaryChat && evidence.Authenticated && evidence.Composer
}

type AccountSummary struct {
	Name  string `json:"name,omitempty"`
	Email string `json:"email,omitempty"`
}

func (account AccountSummary) Empty() bool {
	return account.Name == "" && account.Email == ""
}

type AuthMarker struct {
	Version    int       `json:"version"`
	VerifiedAt time.Time `json:"verified_at"`
}

type TurnState string

const (
	TurnPreparing  TurnState = "preparing"
	TurnSubmitting TurnState = "submitting"
	TurnGenerating TurnState = "generating"
	TurnTool       TurnState = "tool"
	TurnFinal      TurnState = "final"
	TurnCancelled  TurnState = "cancelled"
)

type TurnRequest struct {
	Bootstrap        string
	Prompt           string
	WorkspaceID      string
	Model            string
	Effort           EffortIntent
	ConnectorName    string
	RequireConnector bool
}

type TurnResult struct {
	State        TurnState
	Text         string
	ResultFormat managedagent.ResultFormat
	// The key is only final-turn identity proof; it is never exposed in
	// user-facing result JSON or diagnostic logs.
	finalTurnKey   string
	finalTurnCount int
	ToolObserved   bool
	Model          string
	Connector      string
	// ConnectorRoute reports whether the plugin mention was proven or only
	// included as literal text in the submitted user prompt.
	ConnectorRoute ConnectorRoute
	// Only bounded diagnostic categories, never the configured connector name,
	// browser HTML or prompt text, may be reported for a routing fallback.
	ConnectorRouteDiagnostics ConnectorRouteDiagnostics
}

type ConnectorRouteDiagnostics struct {
	Menu  string
	Typed string
}

type ConnectorRoute string

const (
	ConnectorRouteNone      ConnectorRoute = ""
	ConnectorRouteMenu      ConnectorRoute = "menu"
	ConnectorRouteTyped     ConnectorRoute = "typed_space"
	ConnectorRoutePlainText ConnectorRoute = "plain_text"
)
