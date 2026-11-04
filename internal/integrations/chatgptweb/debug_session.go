package chatgptweb

import (
	"context"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type DebugSession struct {
	ID          string    `json:"id"`
	WorkspaceID string    `json:"workspace_id"`
	SurfaceID   string    `json:"surface_id"`
	ExpiresAt   time.Time `json:"expires_at"`
}

type DebugRuntime interface {
	OpenDebug(context.Context, string, string) (DebugSession, error)
	RunDebug(context.Context, string, string, string, func(context.Context, browser.BrowserTab) error) (DebugSession, error)
	CloseDebug(context.Context, string, string, string) error
}
