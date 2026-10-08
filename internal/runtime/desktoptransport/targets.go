package desktoptransport

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/instance"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	managed "go.mewis.me/codemcp/internal/service"
	"go.mewis.me/codemcp/internal/version"
)

const TargetInspectRequest = "desktop.target.inspect"
const TargetPrepareRequest = "desktop.target.prepare"

type TargetKind string

const (
	TargetNativeWindows TargetKind = "native_windows"
	TargetNativeUnix    TargetKind = "native_unix"
	TargetWSL           TargetKind = "wsl"
)

type TargetState string

const (
	TargetMissing      TargetState = "missing"
	TargetStopped      TargetState = "stopped"
	TargetStarting     TargetState = "starting"
	TargetReady        TargetState = "ready"
	TargetIncompatible TargetState = "incompatible"
	TargetUpgrading    TargetState = "upgrading"
	TargetUnavailable  TargetState = "unavailable"
)

type TargetDiagnostic struct {
	Code      string `json:"code"`
	Retryable bool   `json:"retryable"`
}
type TargetService struct {
	Scope     managed.Scope `json:"scope"`
	Supported bool          `json:"supported"`
	ID        string        `json:"id,omitempty"`
	Backend   string        `json:"backend,omitempty"`
	Installed bool          `json:"installed"`
	Running   bool          `json:"running"`
}
type RuntimeTarget struct {
	ID                desktopprotocol.TargetID            `json:"target_id"`
	Kind              TargetKind                          `json:"kind"`
	Name              string                              `json:"name"`
	Distribution      string                              `json:"distribution,omitempty"`
	Platform          string                              `json:"platform"`
	Arch              string                              `json:"arch"`
	Version           string                              `json:"runtime_version,omitempty"`
	Protocol          int                                 `json:"protocol_version"`
	ConfigRoot        string                              `json:"config_root"`
	ConfigRootID      string                              `json:"config_root_id"`
	BinaryInstalled   bool                                `json:"binary_installed"`
	Configured        bool                                `json:"configured"`
	Running           bool                                `json:"running"`
	Managed           bool                                `json:"managed"`
	OwnershipConflict bool                                `json:"ownership_conflict"`
	State             TargetState                         `json:"state"`
	RuntimeID         desktopprotocol.RuntimeID           `json:"runtime_id,omitempty"`
	RunID             desktopprotocol.RunID               `json:"run_id,omitempty"`
	Endpoints         []Endpoint                          `json:"endpoints,omitempty"`
	Services          []TargetService                     `json:"services"`
	Lifecycle         []capability.ID                     `json:"lifecycle_operations"`
	Readiness         []runtimecontrol.ReadinessComponent `json:"readiness,omitempty"`
	Diagnostics       []TargetDiagnostic                  `json:"diagnostics,omitempty"`
}

type TargetInspector func(context.Context) (RuntimeTarget, error)

// TargetIDForLocation is independent of installation, runtime runs and workspace registration.
// Root paths are interpreted only on their own platform; no Windows/WSL path conversion occurs.
func TargetIDForLocation(kind TargetKind, platform, distribution, root string) (desktopprotocol.TargetID, error) {
	if kind != TargetNativeWindows && kind != TargetNativeUnix && kind != TargetWSL {
		return "", errors.New("unsupported runtime target kind")
	}
	if strings.TrimSpace(root) == "" || len(root) > 4096 || len(distribution) > 256 {
		return "", errors.New("invalid runtime target location")
	}
	if kind == TargetWSL && strings.TrimSpace(distribution) == "" {
		return "", errors.New("WSL distribution is required")
	}
	if kind != TargetWSL && distribution != "" {
		return "", errors.New("native target cannot name a WSL distribution")
	}
	if (kind == TargetNativeWindows && platform != "windows") || (kind == TargetNativeUnix && platform != "linux" && platform != "darwin") || (kind == TargetWSL && platform != "linux") {
		return "", errors.New("runtime target platform does not match kind")
	}
	if kind == TargetNativeWindows {
		root = strings.ToLower(strings.ReplaceAll(root, "/", "\\"))
	}
	data, _ := json.Marshal([]string{string(kind), platform, distribution, root})
	sum := sha256.Sum256(data)
	return desktopprotocol.TargetID(fmt.Sprintf("target_%x", sum[:8])), nil
}

func localTargetLocation(root string) (TargetKind, string, string) {
	kind, name, distro := TargetNativeUnix, "Native "+runtime.GOOS, ""
	if runtime.GOOS == "windows" {
		kind, name = TargetNativeWindows, "Native Windows"
	}
	if runtime.GOOS == "linux" && os.Getenv("WSL_DISTRO_NAME") != "" {
		kind, distro = TargetWSL, os.Getenv("WSL_DISTRO_NAME")
		name = "WSL " + distro
	}
	return kind, name, distro
}

func LocalTargetID(root string) (desktopprotocol.TargetID, error) {
	kind, _, distro := localTargetLocation(root)
	absolute, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return TargetIDForLocation(kind, runtime.GOOS, distro, filepath.Clean(absolute))
}

func InspectLocalTarget(ctx context.Context) (RuntimeTarget, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	root := config.RootPath()
	id, err := LocalTargetID(root)
	if err != nil {
		return RuntimeTarget{}, err
	}
	kind, name, distro := localTargetLocation(root)
	target := RuntimeTarget{ID: id, Kind: kind, Name: name, Distribution: distro, Platform: runtime.GOOS, Arch: runtime.GOARCH,
		Version: version.Version, Protocol: desktopprotocol.Version, ConfigRoot: root, ConfigRootID: string(id), BinaryInstalled: true, State: TargetMissing,
		Services: []TargetService{}, Lifecycle: []capability.ID{}}
	source, err := config.Source()
	if err != nil {
		return RuntimeTarget{}, err
	}
	target.Configured = source.Exists
	if !source.Exists {
		return target, nil
	}
	if _, err := config.Load(); err != nil {
		target.State = TargetUnavailable
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "invalid_config"})
		return target, nil
	}
	if identity, err := instance.NewStore(root).Load(); err == nil {
		target.RuntimeID = desktopprotocol.RuntimeID(identity.ID)
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	status, running, probeErr := application.RuntimeStatus(probeCtx)
	cancel()
	scopes := []managed.Scope{managed.ScopeUser}
	if runtime.GOOS != "windows" {
		scopes = append(scopes, managed.ScopeSystem)
	}
	for _, scope := range scopes {
		service := application.RuntimeServiceOverview(scope)
		target.Services = append(target.Services, TargetService{Scope: scope, Supported: service.Supported, ID: service.ID, Backend: service.Backend, Installed: service.Installed, Running: service.Running})
		if service.Err != "" {
			target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "service_inspection_unavailable", Retryable: true})
		}
	}
	var discovery *Discovery
	file, readErr := os.Open(PathAt(root))
	if readErr == nil {
		data, err := io.ReadAll(io.LimitReader(file, desktopprotocol.MaxFrameBytes+1))
		_ = file.Close()
		var value Discovery
		if err == nil && len(data) <= desktopprotocol.MaxFrameBytes && json.Unmarshal(data, &value) == nil {
			discovery = &value
		}
	}
	projectTargetReadiness(&target, status, running, probeErr, discovery)
	return target, nil
}

// projectTargetReadiness consumes canonical runtime/service observations. It never controls services.
func projectTargetReadiness(target *RuntimeTarget, status runtimecontrol.RuntimeStatus, running bool, probeErr error, discovery *Discovery) {
	target.State = TargetStopped
	target.Running, target.Managed = running, status.Managed
	target.Lifecycle = nil
	if probeErr != nil {
		target.State = TargetUnavailable
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "runtime_probe_unavailable", Retryable: true})
		return
	}
	target.OwnershipConflict = running && !status.Managed
	if running && status.Managed {
		matched := false
		for _, svc := range target.Services {
			if svc.ID == status.ServiceID && string(svc.Scope) == status.ServiceScope && svc.Installed {
				matched = true
			}
		}
		target.OwnershipConflict = !matched || filepath.Clean(status.ConfigRoot) != filepath.Clean(target.ConfigRoot)
	}
	if target.OwnershipConflict {
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "runtime_owner_conflict"})
	} else {
		target.Lifecycle = []capability.ID{capability.RuntimeUp, capability.RuntimeDown, capability.RuntimeRestart}
	}
	if !running {
		return
	}
	target.RunID = desktopprotocol.RunID(status.RunID)
	// Readiness contains identifiers and booleans, not diagnostics or secret-bearing runtime fields.
	for _, component := range status.Readiness {
		target.Readiness = append(target.Readiness, runtimecontrol.ReadinessComponent{ID: component.ID, Configured: component.Configured, Ready: component.Ready})
	}
	if status.Lifecycle == "upgrading" || status.Lifecycle == "stopping" || status.Lifecycle == "reloading" {
		target.State = TargetUpgrading
		return
	}
	if status.Starting || status.Lifecycle != "ready" {
		target.State = TargetStarting
		return
	}
	if discovery == nil {
		target.State = TargetIncompatible
		target.Protocol = 0
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "desktop_protocol_missing"})
		return
	}
	target.Version, target.Protocol = discovery.RuntimeVersion, discovery.Protocol
	if discovery.Version != DiscoveryVersion || discovery.Protocol != desktopprotocol.Version {
		target.State = TargetIncompatible
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "desktop_protocol_incompatible"})
		return
	}
	if discovery.Validate() != nil {
		target.State = TargetUnavailable
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: "invalid_endpoint_discovery", Retryable: true})
		return
	}
	if discovery.TargetID != target.ID || string(discovery.RunID) != status.RunID || discovery.PID != status.PID || discovery.RuntimeID != target.RuntimeID {
		target.State = TargetUnavailable
		code := "stale_endpoint_discovery"
		switch {
		case discovery.TargetID != target.ID:
			code = "endpoint_target_mismatch"
		case string(discovery.RunID) != status.RunID:
			code = "endpoint_run_mismatch"
		case discovery.PID != status.PID:
			code = "endpoint_pid_mismatch"
		case discovery.RuntimeID != target.RuntimeID:
			code = "endpoint_runtime_mismatch"
		}
		target.Diagnostics = append(target.Diagnostics, TargetDiagnostic{Code: code, Retryable: true})
		return
	}
	target.Endpoints = append([]Endpoint(nil), discovery.Endpoints...)
	target.State = TargetReady
}

type TargetPrepareInput struct {
	TargetID desktopprotocol.TargetID `json:"target_id"`
	RunID    desktopprotocol.RunID    `json:"run_id"`
}
type SwitchPreparation struct {
	Destination                RuntimeTarget `json:"destination"`
	ClosePreviousSession       bool          `json:"close_previous_session"`
	DiscardPreviousCredentials bool          `json:"discard_previous_credentials"`
	ClearWorkspaceSelection    bool          `json:"clear_workspace_selection"`
	FreshBootstrapRequired     bool          `json:"fresh_bootstrap_required"`
	RuntimeSurvivesDetach      bool          `json:"runtime_survives_detach"`
}

// PrepareTargetSwitch performs no mutation: authenticate the destination before releasing
// the old attachment, then close its channels and select workspaces afresh in the new runtime.
func PrepareTargetSwitch(target RuntimeTarget, expected TargetPrepareInput) (SwitchPreparation, error) {
	if expected.TargetID.Validate() != nil || expected.RunID.Validate() != nil {
		return SwitchPreparation{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if target.ID != expected.TargetID || target.RunID != expected.RunID {
		return SwitchPreparation{}, &application.OperationError{Code: application.ErrorConflict, Stale: true, Err: errors.New("runtime target changed")}
	}
	if target.State != TargetReady || !target.Running || target.Protocol != desktopprotocol.Version || len(target.Endpoints) == 0 || target.RuntimeID.Validate() != nil {
		return SwitchPreparation{}, applicationOperationError(application.ErrorUnavailable)
	}
	for _, endpoint := range target.Endpoints {
		if err := endpoint.Validate(); err != nil {
			return SwitchPreparation{}, applicationOperationError(application.ErrorUnavailable)
		}
	}
	return SwitchPreparation{Destination: target, ClosePreviousSession: true, DiscardPreviousCredentials: true, ClearWorkspaceSelection: true, FreshBootstrapRequired: true, RuntimeSurvivesDetach: true}, nil
}

func ValidateTargetAttachment(target RuntimeTarget, binding desktopprotocol.SessionBinding) error {
	if err := binding.Validate(); err != nil {
		return err
	}
	if target.State != TargetReady || !target.Running || target.Protocol != binding.Version || target.ID != binding.TargetID || target.RuntimeID != binding.RuntimeID || target.RunID != binding.RunID {
		return desktopProtocolError(desktopprotocol.ErrorStaleSession, "target attachment no longer matches runtime")
	}
	return nil
}

func (server *Server) handleTargetRequest(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) (any, error) {
	if server.targetInspector == nil {
		return nil, applicationOperationError(application.ErrorUnavailable)
	}
	if request.Name == TargetInspectRequest {
		if _, err := decodeStrictJSON[struct{}](request.Payload); err != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
	}
	var expected TargetPrepareInput
	if request.Name == TargetPrepareRequest {
		var err error
		expected, err = decodeStrictJSON[TargetPrepareInput](request.Payload)
		if err != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
	}
	target, err := server.targetInspector(ctx)
	if err != nil {
		return nil, err
	}
	if target.ID != binding.TargetID || target.RuntimeID != binding.RuntimeID || target.RunID != binding.RunID {
		return nil, &application.OperationError{Code: application.ErrorConflict, Stale: true, Err: errors.New("runtime target changed")}
	}
	if request.Name == TargetPrepareRequest {
		return PrepareTargetSwitch(target, expected)
	}
	return target, nil
}

// InvokeTargetLifecycle also works before the Desktop server exists. Lifecycle policy
// stays in the canonical operation dispatcher and service.Lifecycle.
func InvokeTargetLifecycle(ctx context.Context, dispatcher OperationDispatcher, target RuntimeTarget, expected desktopprotocol.TargetID, action string, scope managed.Scope, confirmed bool) (any, error) {
	if expected.Validate() != nil {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	if target.ID != expected {
		return nil, applicationOperationError(application.ErrorConflict)
	}
	if target.OwnershipConflict {
		return nil, applicationOperationError(application.ErrorConflict)
	}
	var operation capability.ID
	switch action {
	case "up":
		operation = capability.RuntimeUp
	case "down":
		operation = capability.RuntimeDown
	case "restart":
		operation = capability.RuntimeRestart
	default:
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	permitted := false
	for _, id := range target.Lifecycle {
		if id == operation {
			permitted = true
		}
	}
	if !permitted {
		return nil, applicationOperationError(application.ErrorUnavailable)
	}
	input, _ := json.Marshal(application.RuntimeActionInput{Scope: scope})
	payload, _ := json.Marshal(InvokePayload{Input: input, Confirmed: confirmed})
	return dispatchDesktopOperation(ctx, dispatcher, string(operation), payload)
}
