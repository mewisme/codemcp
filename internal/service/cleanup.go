package service

import "context"

// BrokenServiceDefinition is a verified CodeMCP-managed service with an
// unusable executable. Inspection never modifies the operating system.
type BrokenServiceDefinition struct {
	ID         string `json:"id"`
	Scope      Scope  `json:"scope"`
	ConfigRoot string `json:"config_root"`
	Binary     string `json:"binary"`
	Reason     string `json:"reason"`
	Removed    bool   `json:"removed"`
}

type ServiceCleanupOptions struct {
	HomeDir          string
	CurrentServiceID string
	ServiceID        string
	Apply            bool
}

// CleanupBrokenServiceDefinitions discovers broken user-service definitions.
// Apply requires a specific ID and revalidates ownership and runtime state
// immediately before removal. Other service scopes are never scanned.
func CleanupBrokenServiceDefinitions(ctx context.Context, options ServiceCleanupOptions) ([]BrokenServiceDefinition, error) {
	return cleanupBrokenServiceDefinitions(ctx, options)
}
