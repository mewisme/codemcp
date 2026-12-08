package desktoptransport

import (
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

// Desktop never receives layout paths, the migration journal or first-run
// credentials from install.run / update.apply. The Go owners keep returning their
// complete results to CLI/TUI; Desktop gets these allowlisted outcomes only.

const desktopMaintenanceTextLimit = 512

type desktopExternalCommand struct {
	Command string `json:"command"`
	Reason  string `json:"reason"`
}

type desktopUpdateApply struct {
	Current   string                  `json:"current"`
	Target    string                  `json:"target"`
	Changed   bool                    `json:"changed"`
	Downgrade bool                    `json:"downgrade"`
	Notice    string                  `json:"notice,omitempty"`
	External  *desktopExternalCommand `json:"external,omitempty"`
}

type desktopInstallIntegration struct {
	Integration string `json:"integration"`
	State       string `json:"state"`
}

type desktopInstallRun struct {
	Version          string                      `json:"version"`
	AlreadyInstalled bool                        `json:"already_installed"`
	Initialized      bool                        `json:"initialized"`
	MCPTokenIssued   bool                        `json:"mcp_token_issued"`
	RuntimeAction    string                      `json:"runtime_action,omitempty"`
	RuntimeScope     string                      `json:"runtime_scope,omitempty"`
	RuntimeChanged   bool                        `json:"runtime_changed"`
	External         *desktopExternalCommand     `json:"external,omitempty"`
	Integrations     []desktopInstallIntegration `json:"integrations"`
	Warnings         []string                    `json:"warnings"`
}

func boundedMaintenanceText(value string) string {
	value = strings.TrimSpace(value)
	if len(value) > desktopMaintenanceTextLimit {
		value = value[:desktopMaintenanceTextLimit]
	}
	return value
}

func projectExternalCommand(external *application.ExternalCommand) *desktopExternalCommand {
	if external == nil {
		return nil
	}
	return &desktopExternalCommand{Command: boundedMaintenanceText(external.Command), Reason: boundedMaintenanceText(external.Reason)}
}

func projectDesktopMaintenance(operation capability.ID, value any) (any, bool) {
	switch result := value.(type) {
	case application.UpdateApplyResult:
		if operation != capability.UpdateApply {
			return nil, false
		}
		return desktopUpdateApply{
			Current: result.Result.Current, Target: result.Result.Target, Changed: result.Result.Changed,
			Downgrade: result.Result.Downgrade, Notice: boundedMaintenanceText(result.Notice),
			External: projectExternalCommand(result.External),
		}, true
	case application.InstallCurrentResult:
		if operation != capability.InstallRun {
			return nil, false
		}
		projected := desktopInstallRun{
			Version: result.Version, AlreadyInstalled: result.AlreadyInstalled,
			Initialized: result.Setup.Initialized, MCPTokenIssued: result.Setup.MCPToken != "",
			Integrations: []desktopInstallIntegration{}, Warnings: []string{},
		}
		if runtime := result.Setup.Runtime; runtime != nil {
			projected.RuntimeAction, projected.RuntimeScope = runtime.Action, string(runtime.Scope)
			projected.RuntimeChanged = runtime.Changed
			projected.External = projectExternalCommand(runtime.External)
		}
		for _, integration := range result.Supplemental.Integrations {
			projected.Integrations = append(projected.Integrations, desktopInstallIntegration{Integration: integration.Integration, State: integration.State})
		}
		for _, warning := range result.Supplemental.Warnings {
			projected.Warnings = append(projected.Warnings, boundedMaintenanceText(warning))
		}
		return projected, true
	}
	return nil, false
}
