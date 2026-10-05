package application

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/install"
	"go.mewis.me/codemcp/internal/migration/released024"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	managed "go.mewis.me/codemcp/internal/service"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

const (
	SetupStepCoreRuntime          = "core.runtime"
	SetupStepIntegrationRTK       = "integration.rtk"
	SetupStepIntegrationCodeGraph = "integration.codegraph"
	SetupStepIntegrationCFTunnel  = "integration.cf-tunnel"
)

var ErrUnknownSetupStep = errors.New("unknown setup step")

type SetupImportance string

const (
	SetupRequired    SetupImportance = "required"
	SetupRecommended SetupImportance = "recommended"
	SetupOptional    SetupImportance = "optional"
)

type SetupState string

const (
	SetupReady        SetupState = "ready"
	SetupUnconfigured SetupState = "unconfigured"
	SetupNeedsAction  SetupState = "needs_action"
	SetupUnavailable  SetupState = "unavailable"
	SetupFailed       SetupState = "failed"
)

type SetupAction string

const (
	SetupActionExecute SetupAction = "execute"
	SetupActionVerify  SetupAction = "verify"
)

type SetupDiagnostic struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

type SetupComponent struct {
	ID         string     `json:"id"`
	State      SetupState `json:"state"`
	Configured bool       `json:"configured"`
	Ready      bool       `json:"ready"`
	Existing   bool       `json:"existing"`
	Detail     string     `json:"detail,omitempty"`
}

type SetupStep struct {
	ID                      string            `json:"id"`
	Title                   string            `json:"title"`
	Importance              SetupImportance   `json:"importance"`
	State                   SetupState        `json:"state"`
	Configured              bool              `json:"configured"`
	Ready                   bool              `json:"ready"`
	Existing                bool              `json:"existing"`
	Prerequisites           []string          `json:"prerequisites"`
	Actions                 []SetupAction     `json:"actions"`
	Retryable               bool              `json:"retryable"`
	Idempotent              bool              `json:"idempotent"`
	RequiresUserInteraction bool              `json:"requires_user_interaction"`
	Components              []SetupComponent  `json:"components,omitempty"`
	Diagnostics             []SetupDiagnostic `json:"diagnostics,omitempty"`
}

type SetupInventory struct {
	Platform        string      `json:"platform"`
	Arch            string      `json:"arch"`
	WSLDistribution string      `json:"wsl_distribution,omitempty"`
	Steps           []SetupStep `json:"steps"`
}

type SetupProgress struct {
	Sequence uint64 `json:"sequence"`
	StepID   string `json:"step_id"`
	Phase    string `json:"phase"`
	State    string `json:"state"`
	Message  string `json:"message,omitempty"`
	Terminal bool   `json:"terminal,omitempty"`
}

type SetupExecution struct {
	Step      SetupStep       `json:"step"`
	Progress  []SetupProgress `json:"progress"`
	Succeeded bool            `json:"succeeded"`
}

type SetupVerification struct {
	Step     SetupStep `json:"step"`
	Verified bool      `json:"verified"`
}

type setupIntegrationObservation struct {
	Enabled          bool
	Verified         bool
	Existing         bool
	ManagedSupported bool
	Detail           string
}

type setupDependencies struct {
	Installation func() (InstallationOverview, error)
	Config       func() (config.Inspection, error)
	Migration    func(context.Context) (released024.Manifest, error)
	Runtime      func(context.Context) (runtimecontrol.RuntimeStatus, bool, error)
	Service      func(managed.Scope) ServiceOverview
	Install      func(context.Context, InstallCurrentOptions) (InstallCurrentResult, error)
	Initialize   func(InitOptions) (InitResult, error)
	RuntimeUp    func(context.Context) (RuntimeActionResult, error)

	RTKStatus       func(context.Context) (setupIntegrationObservation, error)
	RTKEnsure       func(context.Context, IntegrationEnsureOptions) (IntegrationEnsureResult, error)
	CodeGraphStatus func(context.Context) (setupIntegrationObservation, error)
	CodeGraphEnsure func(context.Context, IntegrationEnsureOptions) (IntegrationEnsureResult, error)
	CFTunnelStatus  func(context.Context) (setupIntegrationObservation, error)
	CFTunnelEnsure  func(context.Context, IntegrationEnsureOptions) (IntegrationEnsureResult, error)

	Platform        string
	Arch            string
	WSLDistribution string
}

type SetupService struct {
	deps setupDependencies
}

func NewSetupService() *SetupService {
	rtkService := NewRTKService()
	codeGraphService := NewCodeGraphService()
	cfTunnelService := NewCFTunnelService()
	return &SetupService{deps: setupDependencies{
		Installation: LoadInstallationOverview,
		Config:       config.Inspect,
		Migration: func(ctx context.Context) (released024.Manifest, error) {
			return released024.Detect(ctx, released024.Options{})
		},
		Runtime:    RuntimeStatus,
		Service:    RuntimeServiceOverview,
		Install:    InstallCurrentContext,
		Initialize: Initialize,
		RuntimeUp: func(ctx context.Context) (RuntimeActionResult, error) {
			return ManagedRuntimeAction(ctx, "up", "")
		},
		RTKStatus: func(ctx context.Context) (setupIntegrationObservation, error) {
			status, err := rtkService.Status(ctx)
			return setupIntegrationObservation{
				Enabled: status.Enabled, Verified: status.Verified,
				Existing:         status.Verified && strings.TrimSpace(status.Path) != "",
				ManagedSupported: status.ManagedSupported,
				Detail:           strings.TrimSpace(status.Version),
			}, err
		},
		RTKEnsure: func(ctx context.Context, options IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
			return rtkService.EnsureAvailable(ctx, options)
		},
		CodeGraphStatus: func(ctx context.Context) (setupIntegrationObservation, error) {
			status, err := codeGraphService.Status(ctx)
			return setupIntegrationObservation{
				Enabled: status.Enabled, Verified: status.Resolution.Verified,
				Existing:         status.Resolution.Verified && strings.TrimSpace(status.Resolution.Path) != "",
				ManagedSupported: status.ManagedSupported,
				Detail:           strings.TrimSpace(status.PinnedVersion),
			}, err
		},
		CodeGraphEnsure: func(ctx context.Context, options IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
			return codeGraphService.EnsureAvailable(ctx, options)
		},
		CFTunnelStatus: func(ctx context.Context) (setupIntegrationObservation, error) {
			status, err := cfTunnelService.Status(ctx)
			return setupIntegrationObservation{
				Enabled: true, Verified: status.Verified,
				Existing:         status.Verified && strings.TrimSpace(status.Path) != "",
				ManagedSupported: status.ManagedSupported,
				Detail:           strings.TrimSpace(status.Version),
			}, err
		},
		CFTunnelEnsure: func(ctx context.Context, options IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
			return cfTunnelService.EnsureAvailable(ctx, options)
		},
		Platform:        runtime.GOOS,
		Arch:            runtime.GOARCH,
		WSLDistribution: strings.TrimSpace(os.Getenv("WSL_DISTRO_NAME")),
	}}
}

func (service *SetupService) Inspect(ctx context.Context) SetupInventory {
	if ctx == nil {
		ctx = context.Background()
	}
	if service == nil {
		service = NewSetupService()
	}
	steps := []SetupStep{
		service.inspectCore(ctx),
		service.inspectIntegration(ctx, SetupStepIntegrationRTK),
		service.inspectIntegration(ctx, SetupStepIntegrationCodeGraph),
		service.inspectIntegration(ctx, SetupStepIntegrationCFTunnel),
	}
	return SetupInventory{
		Platform:        setupText(service.deps.Platform),
		Arch:            setupText(service.deps.Arch),
		WSLDistribution: setupText(service.deps.WSLDistribution),
		Steps:           steps,
	}
}

func (service *SetupService) Execute(ctx context.Context, stepID string) (SetupExecution, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if service == nil {
		service = NewSetupService()
	}
	stepID = strings.TrimSpace(stepID)
	if !validSetupStepID(stepID) {
		return SetupExecution{}, fmt.Errorf("%w %q", ErrUnknownSetupStep, stepID)
	}
	before := service.step(ctx, stepID)
	progress := newSetupProgressCollector(stepID)
	if before.Ready {
		progress.add("inspect", string(SetupReady), "Already ready", true)
		return SetupExecution{Step: before, Progress: progress.values, Succeeded: true}, nil
	}
	var runErr error
	switch stepID {
	case SetupStepCoreRuntime:
		runErr = service.executeCore(ctx, progress)
	case SetupStepIntegrationRTK:
		runErr = service.executeIntegration(ctx, progress, service.deps.RTKEnsure)
	case SetupStepIntegrationCodeGraph:
		runErr = service.executeIntegration(ctx, progress, service.deps.CodeGraphEnsure)
	case SetupStepIntegrationCFTunnel:
		runErr = service.executeIntegration(ctx, progress, service.deps.CFTunnelEnsure)
	}
	after := service.step(ctx, stepID)
	if runErr != nil {
		after.State = SetupFailed
		after.Ready = false
		after.Retryable = true
		after.Diagnostics = append(after.Diagnostics, setupDiagnostic("execution_failed", runErr, true))
		progress.add("complete", string(SetupFailed), setupText(runErr.Error()), true)
		return SetupExecution{Step: after, Progress: progress.values, Succeeded: false}, nil
	}
	progress.add("verify", string(after.State), setupCompletionMessage(after), true)
	return SetupExecution{Step: after, Progress: progress.values, Succeeded: true}, nil
}

func (service *SetupService) Verify(ctx context.Context, stepID string) (SetupVerification, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if service == nil {
		service = NewSetupService()
	}
	stepID = strings.TrimSpace(stepID)
	if !validSetupStepID(stepID) {
		return SetupVerification{}, fmt.Errorf("%w %q", ErrUnknownSetupStep, stepID)
	}
	step := service.step(ctx, stepID)
	return SetupVerification{Step: step, Verified: step.Ready}, nil
}

func (service *SetupService) step(ctx context.Context, stepID string) SetupStep {
	switch stepID {
	case SetupStepCoreRuntime:
		return service.inspectCore(ctx)
	case SetupStepIntegrationRTK, SetupStepIntegrationCodeGraph, SetupStepIntegrationCFTunnel:
		return service.inspectIntegration(ctx, stepID)
	default:
		return SetupStep{}
	}
}

func (service *SetupService) inspectCore(ctx context.Context) SetupStep {
	step := baseSetupStep(SetupStepCoreRuntime, "CodeMCP runtime", SetupRequired)
	components := make([]SetupComponent, 0, 5)

	systemReady := false
	systemUnavailable := false
	if service.deps.Service == nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("system_check_unavailable", "managed service capability inspection is unavailable", true))
	} else {
		user := service.deps.Service(managed.ScopeUser)
		systemReady = user.Supported
		systemUnavailable = !user.Supported
		detail := "managed user service supported"
		if !user.Supported {
			detail = "managed user service unsupported"
			step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("system_unsupported", detail, false))
		}
		components = append(components, setupComponent("system", systemReady, systemReady, false, detail))
	}

	installationReady := false
	installationMethod := install.MethodUnknown
	if service.deps.Installation == nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("installation_unavailable", "installation inspection is unavailable", true))
	} else if overview, err := service.deps.Installation(); err != nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnostic("installation_inspect_failed", err, true))
	} else {
		installationMethod = overview.Detection.Method
		existing := strings.TrimSpace(overview.Detection.Executable) != "" || installationMethod != install.MethodUnknown
		installationReady = existing
		detail := string(installationMethod)
		if strings.TrimSpace(overview.ManagedVersion) != "" {
			detail += " · " + overview.ManagedVersion
		}
		components = append(components, setupComponent("installation", installationReady, existing, existing, detail))
		step.Existing = step.Existing || existing
	}

	configReady := false
	if service.deps.Config == nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("configuration_unavailable", "configuration inspection is unavailable", true))
	} else if inspection, err := service.deps.Config(); err != nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnostic("configuration_inspect_failed", err, true))
	} else {
		configReady = inspection.Exists
		components = append(components, setupComponent("configuration", configReady, configReady, configReady, setupBoolDetail(configReady, "existing configuration", "configuration required")))
		step.Configured = configReady
		step.Existing = step.Existing || configReady
	}

	migrationReady := true
	if service.deps.Migration != nil {
		if manifest, err := service.deps.Migration(ctx); err != nil {
			migrationReady = false
			step.Diagnostics = append(step.Diagnostics, setupDiagnostic("migration_inspect_failed", err, true))
		} else {
			pending := manifest.Found && !configReady
			migrationReady = !pending
			detail := "no predecessor state"
			if pending {
				detail = "predecessor state detected"
			} else if manifest.Found {
				detail = "current configuration takes precedence"
			}
			components = append(components, setupComponent("migration", migrationReady, manifest.Found, manifest.Found, detail))
		}
	}

	runtimeReady := false
	runtimeExisting := false
	if service.deps.Runtime == nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("runtime_unavailable", "runtime inspection is unavailable", true))
	} else if _, running, err := service.deps.Runtime(ctx); err != nil {
		step.Diagnostics = append(step.Diagnostics, setupDiagnostic("runtime_inspect_failed", err, true))
	} else {
		runtimeReady = running
		runtimeExisting = running
		if service.deps.Service != nil {
			user := service.deps.Service(managed.ScopeUser)
			runtimeExisting = runtimeExisting || user.Installed
			if service.deps.Platform != "windows" {
				system := service.deps.Service(managed.ScopeSystem)
				runtimeExisting = runtimeExisting || system.Installed
			}
		}
		components = append(components, setupComponent("runtime", runtimeReady, runtimeExisting, runtimeExisting, setupBoolDetail(runtimeReady, "runtime running", "runtime not running")))
		step.Existing = step.Existing || runtimeExisting
	}

	step.Components = components
	step.Ready = systemReady && installationReady && configReady && migrationReady && runtimeReady && len(step.Diagnostics) == 0
	if step.Ready {
		step.State = SetupReady
		step.Actions = []SetupAction{SetupActionVerify}
		step.Retryable = false
	} else if systemUnavailable {
		step.State = SetupUnavailable
		step.Actions = []SetupAction{SetupActionVerify}
		step.Retryable = false
	} else if len(step.Diagnostics) > 0 {
		step.State = SetupFailed
		step.Actions = []SetupAction{SetupActionExecute, SetupActionVerify}
		step.Retryable = true
	} else {
		step.State = SetupNeedsAction
		step.Actions = []SetupAction{SetupActionExecute, SetupActionVerify}
		step.Retryable = true
	}
	_ = installationMethod
	return step
}

func (service *SetupService) inspectIntegration(ctx context.Context, stepID string) SetupStep {
	importance, title := SetupRecommended, ""
	status := service.deps.RTKStatus
	switch stepID {
	case SetupStepIntegrationRTK:
		title = "RTK"
	case SetupStepIntegrationCodeGraph:
		title = "CodeGraph"
		status = service.deps.CodeGraphStatus
	case SetupStepIntegrationCFTunnel:
		title = "Cloudflare Quick Tunnel"
		importance = SetupOptional
		status = service.deps.CFTunnelStatus
	}
	step := baseSetupStep(stepID, title, importance)
	step.Prerequisites = []string{SetupStepCoreRuntime}
	step.Actions = []SetupAction{SetupActionExecute, SetupActionVerify}

	if service.deps.Config == nil {
		step.State = SetupFailed
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("configuration_unavailable", "configuration inspection is unavailable", true))
		return step
	}
	inspection, err := service.deps.Config()
	if err != nil {
		step.State = SetupFailed
		step.Diagnostics = append(step.Diagnostics, setupDiagnostic("configuration_inspect_failed", err, true))
		return step
	}
	if !inspection.Exists {
		step.State = SetupUnconfigured
		step.Retryable = false
		return step
	}
	if stepID == SetupStepIntegrationCFTunnel {
		cfg := inspection.Config
		if !cfg.Telegram.Enabled || !cfg.Telegram.LogsMiniApp.Enabled {
			step.State = SetupUnconfigured
			step.Retryable = false
			return step
		}
	}
	if status == nil {
		step.State = SetupFailed
		step.Diagnostics = append(step.Diagnostics, setupDiagnosticText("integration_unavailable", title+" status is unavailable", true))
		return step
	}
	observation, err := status(ctx)
	if err != nil {
		step.State = SetupFailed
		step.Retryable = true
		step.Diagnostics = append(step.Diagnostics, setupDiagnostic("integration_inspect_failed", err, true))
		return step
	}
	step.Configured = observation.Enabled
	step.Existing = observation.Existing
	if !observation.Enabled {
		step.State = SetupUnconfigured
		step.Retryable = false
		return step
	}
	if observation.Verified {
		step.State = SetupReady
		step.Ready = true
		step.Retryable = false
		step.Actions = []SetupAction{SetupActionVerify}
		return step
	}
	if !observation.ManagedSupported {
		step.State = SetupUnavailable
		step.Retryable = false
		step.Diagnostics = append(step.Diagnostics, SetupDiagnostic{
			Code: "managed_install_unsupported", Message: setupText(title + " managed installation is unsupported on this platform"),
		})
		return step
	}
	step.State = SetupNeedsAction
	step.Retryable = true
	return step
}

func (service *SetupService) executeCore(ctx context.Context, progress *setupProgressCollector) error {
	before := service.inspectCore(ctx)
	if before.Ready {
		return nil
	}
	installation, installErr := service.deps.Installation()
	if installErr != nil {
		return installErr
	}
	existingInstall := strings.TrimSpace(installation.Detection.Executable) != "" || installation.Detection.Method != install.MethodUnknown
	if !existingInstall {
		if service.deps.Install == nil {
			return errors.New("canonical install workflow is unavailable")
		}
		_, err := service.deps.Install(ctx, InstallCurrentOptions{
			SkipMissingIntegrations: true,
			Observe: func(event InstallCutoverEvent) {
				progress.add(event.Stage, event.State, event.Message, false)
			},
			ObserveIntegration: func(event IntegrationEnsureEvent) {
				progress.add("integration."+event.Integration+"."+event.Phase, event.State, event.Message, false)
			},
		})
		return err
	}

	inspection, err := service.deps.Config()
	if err != nil {
		return err
	}
	if !inspection.Exists {
		if service.deps.Initialize == nil {
			return errors.New("configuration initialization is unavailable")
		}
		progress.add("configure", "running", "Preparing CodeMCP configuration", false)
		if _, err := service.deps.Initialize(InitOptions{Context: ctx}); err != nil && !errors.Is(err, ErrConfigurationExists) {
			return err
		}
		progress.add("configure", "success", "CodeMCP configuration ready", false)
	}
	_, running, err := service.deps.Runtime(ctx)
	if err != nil {
		return err
	}
	if !running {
		if service.deps.RuntimeUp == nil {
			return errors.New("managed runtime lifecycle is unavailable")
		}
		progress.add("runtime", "running", "Starting managed CodeMCP runtime", false)
		result, err := service.deps.RuntimeUp(ctx)
		if err != nil {
			return err
		}
		if result.External != nil {
			return fmt.Errorf("managed runtime requires external setup: %s", setupText(result.External.Reason))
		}
		progress.add("runtime", "success", "Managed CodeMCP runtime ready", false)
	}
	return nil
}

func (service *SetupService) executeIntegration(ctx context.Context, progress *setupProgressCollector, ensure func(context.Context, IntegrationEnsureOptions) (IntegrationEnsureResult, error)) error {
	if ensure == nil {
		return errors.New("integration provisioning authority is unavailable")
	}
	_, err := ensure(ctx, IntegrationEnsureOptions{Observe: func(event IntegrationEnsureEvent) {
		progress.add(event.Phase, event.State, event.Message, false)
	}})
	return err
}

func baseSetupStep(id, title string, importance SetupImportance) SetupStep {
	return SetupStep{
		ID: id, Title: title, Importance: importance, State: SetupNeedsAction,
		Prerequisites: []string{}, Actions: []SetupAction{SetupActionExecute, SetupActionVerify},
		Retryable: true, Idempotent: true, Components: []SetupComponent{}, Diagnostics: []SetupDiagnostic{},
	}
}

func setupComponent(id string, ready, configured, existing bool, detail string) SetupComponent {
	state := SetupNeedsAction
	if ready {
		state = SetupReady
	}
	return SetupComponent{ID: id, State: state, Configured: configured, Ready: ready, Existing: existing, Detail: setupText(detail)}
}

func validSetupStepID(id string) bool {
	switch id {
	case SetupStepCoreRuntime, SetupStepIntegrationRTK, SetupStepIntegrationCodeGraph, SetupStepIntegrationCFTunnel:
		return true
	default:
		return false
	}
}

func setupDiagnostic(code string, err error, retryable bool) SetupDiagnostic {
	if err == nil {
		return SetupDiagnostic{Code: code, Retryable: retryable}
	}
	return setupDiagnosticText(code, err.Error(), retryable)
}

func setupDiagnosticText(code, message string, retryable bool) SetupDiagnostic {
	return SetupDiagnostic{Code: setupText(code), Message: setupText(message), Retryable: retryable}
}

func setupText(value string) string {
	value = tracepkg.SanitizeText(value)
	value = strings.Join(strings.Fields(strings.TrimSpace(value)), " ")
	const limit = 512
	if len(value) > limit {
		value = value[:limit]
	}
	return value
}

func setupBoolDetail(value bool, yes, no string) string {
	if value {
		return yes
	}
	return no
}

func setupCompletionMessage(step SetupStep) string {
	switch step.State {
	case SetupReady:
		return "Setup step ready"
	case SetupUnconfigured:
		return "Setup step remains unconfigured"
	case SetupUnavailable:
		return "Setup step unavailable on this target"
	case SetupFailed:
		return "Setup step failed verification"
	default:
		return "Setup step still requires action"
	}
}

type setupProgressCollector struct {
	stepID string
	next   uint64
	values []SetupProgress
}

func newSetupProgressCollector(stepID string) *setupProgressCollector {
	return &setupProgressCollector{stepID: stepID, next: 1, values: []SetupProgress{}}
}

func (collector *setupProgressCollector) add(phase, state, message string, terminal bool) {
	if collector == nil {
		return
	}
	collector.values = append(collector.values, SetupProgress{
		Sequence: collector.next, StepID: collector.stepID,
		Phase: setupText(phase), State: setupText(state), Message: setupText(message), Terminal: terminal,
	})
	collector.next++
}
