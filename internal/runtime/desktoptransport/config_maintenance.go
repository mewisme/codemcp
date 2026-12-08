package desktoptransport

import (
	"context"
	"errors"
	"os"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

// Literal confirmations the native shell must forward for destructive config
// maintenance. They are checked again here so a replayed argv cannot skip them.
const (
	ConfigReinitializeConfirmation = "REINITIALIZE CONFIGURATION"
	ConfigDeleteConfirmation       = "DELETE CONFIGURATION"
)

// ConfigInitializeResult is consumed only by the trusted native launcher,
// which moves MCPToken into a zeroizing buffer and never forwards it to React.
type ConfigInitializeResult struct {
	TargetID           desktopprotocol.TargetID `json:"target_id"`
	Configured         bool                     `json:"configured"`
	State              TargetState              `json:"state"`
	MCPToken           string                   `json:"mcp_token"`
	RuntimeSyncPending bool                     `json:"runtime_sync_pending"`
}

type ConfigResetResult struct {
	TargetID   desktopprotocol.TargetID `json:"target_id"`
	Configured bool                     `json:"configured"`
	State      TargetState              `json:"state"`
}

// inspectStoppedLocalTarget re-inspects the exact local target right before a
// maintenance action. Both actions require a stopped, uncontested runtime.
func inspectStoppedLocalTarget(ctx context.Context, expected desktopprotocol.TargetID, confirmed bool) (RuntimeTarget, error) {
	if !confirmed || expected.Validate() != nil {
		return RuntimeTarget{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	root := config.RootPath()
	id, err := LocalTargetID(root)
	if err != nil {
		return RuntimeTarget{}, err
	}
	if id != expected {
		return RuntimeTarget{}, applicationOperationError(application.ErrorConflict)
	}
	target, err := InspectLocalTarget(ctx)
	if err != nil {
		return RuntimeTarget{}, err
	}
	if target.ID != expected || target.OwnershipConflict {
		return RuntimeTarget{}, applicationOperationError(application.ErrorConflict)
	}
	if target.Running || target.State == TargetReady || target.State == TargetStarting {
		return RuntimeTarget{}, applicationOperationError(application.ErrorConflict)
	}
	return target, nil
}

// InitializeLocalConfig runs canonical config.init for the exact stopped local
// target. Non-force initialization never overwrites; force keeps the existing
// configuration and rotates the MCP token (Go owner semantics).
func InitializeLocalConfig(
	ctx context.Context,
	initialize func(application.InitOptions) (application.InitResult, error),
	expected desktopprotocol.TargetID,
	force, confirmed bool,
	confirmation string,
) (ConfigInitializeResult, error) {
	if initialize == nil {
		return ConfigInitializeResult{}, applicationOperationError(application.ErrorUnavailable)
	}
	if force && confirmation != ConfigReinitializeConfirmation {
		return ConfigInitializeResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if !force && confirmation != "" {
		return ConfigInitializeResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	before, err := inspectStoppedLocalTarget(ctx, expected, confirmed)
	if err != nil {
		return ConfigInitializeResult{}, err
	}
	if force && !before.Configured {
		// Force is a reinitialization of an existing configuration only.
		return ConfigInitializeResult{}, applicationOperationError(application.ErrorConflict)
	}
	result, err := initialize(application.InitOptions{Context: ctx, Force: force})
	if err != nil {
		if errors.Is(err, application.ErrConfigurationExists) {
			return ConfigInitializeResult{}, &application.OperationError{Code: application.ErrorConflict, Err: err}
		}
		return ConfigInitializeResult{}, err
	}
	after, err := InspectLocalTarget(ctx)
	if err != nil {
		return ConfigInitializeResult{}, err
	}
	if !after.Configured {
		return ConfigInitializeResult{}, applicationOperationError(application.ErrorUnavailable)
	}
	return ConfigInitializeResult{TargetID: expected, Configured: true, State: after.State, MCPToken: result.MCPToken, RuntimeSyncPending: result.RuntimeSyncPending}, nil
}

// ResetLocalConfig runs canonical config.uninit for the exact stopped local
// target and verifies the configuration is gone before reporting success.
func ResetLocalConfig(
	ctx context.Context,
	uninitialize func(ctx context.Context, root string) error,
	expected desktopprotocol.TargetID,
	confirmed bool,
	confirmation string,
) (ConfigResetResult, error) {
	if uninitialize == nil {
		return ConfigResetResult{}, applicationOperationError(application.ErrorUnavailable)
	}
	if confirmation != ConfigDeleteConfirmation {
		return ConfigResetResult{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if _, err := inspectStoppedLocalTarget(ctx, expected, confirmed); err != nil {
		return ConfigResetResult{}, err
	}
	root := config.RootPath()
	if err := uninitialize(ctx, root); err != nil {
		return ConfigResetResult{}, err
	}
	// The Go owner removes the root itself when it ends up empty; a vanished
	// root is the strongest proof. Otherwise the configuration must be absent.
	if _, statErr := os.Stat(root); statErr == nil {
		source, err := config.Source()
		if err != nil {
			return ConfigResetResult{}, err
		}
		if source.Exists {
			return ConfigResetResult{}, applicationOperationError(application.ErrorUnavailable)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return ConfigResetResult{}, statErr
	}
	return ConfigResetResult{TargetID: expected, Configured: false, State: TargetMissing}, nil
}
