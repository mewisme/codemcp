package chatgptweb

import (
	"context"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

const (
	SurfaceProviderBrowser = "browser"
	SurfaceProviderDesktop = "desktop"
)

type DesktopProfileStatus struct {
	Available       bool   `json:"available"`
	Engine          string `json:"engine,omitempty"`
	ProfileID       string `json:"profile_id,omitempty"`
	Ready           bool   `json:"ready"`
	Capacity        int    `json:"capacity"`
	ActiveAgents    int    `json:"active_agents"`
	PrimaryAttached bool   `json:"primary_attached"`
}

type DesktopRuntime interface {
	AgentBackendRuntime
	ProfileStatus() DesktopProfileStatus
	AcquirePrimary(context.Context) (browser.BrowserTab, error)
	AcquireEffortProbe(context.Context) (browser.BrowserTab, func(context.Context) error, error)
	PrepareLogin(context.Context) error
	VerifyLogin(context.Context, bool) error
	Logout(context.Context) error
}
