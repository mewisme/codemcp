package application

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/install"
	"go.mewis.me/codemcp/internal/migration/released024"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	managed "go.mewis.me/codemcp/internal/service"
)

func setupTestDependencies() setupDependencies {
	return setupDependencies{
		Installation: func() (InstallationOverview, error) {
			return InstallationOverview{Detection: install.Detection{Method: install.MethodDevelopment, Executable: "/tmp/cm"}}, nil
		},
		Config: func() (config.Inspection, error) {
			return config.Inspection{Config: config.Default()}, nil
		},
		Migration: func(context.Context) (released024.Manifest, error) {
			return released024.Manifest{}, nil
		},
		Runtime: func(context.Context) (runtimecontrol.RuntimeStatus, bool, error) {
			return runtimecontrol.RuntimeStatus{}, false, nil
		},
		Service: func(managed.Scope) ServiceOverview { return ServiceOverview{Supported: true} },
		RTKStatus: func(context.Context) (setupIntegrationObservation, error) {
			return setupIntegrationObservation{Enabled: true, ManagedSupported: true}, nil
		},
		CodeGraphStatus: func(context.Context) (setupIntegrationObservation, error) {
			return setupIntegrationObservation{Enabled: true, ManagedSupported: true}, nil
		},
		CFTunnelStatus: func(context.Context) (setupIntegrationObservation, error) {
			return setupIntegrationObservation{Enabled: true, ManagedSupported: true}, nil
		},
		Platform: "linux", Arch: "amd64", WSLDistribution: "Ubuntu",
	}
}

func TestSetupInventoryUsesStableImportanceClassesAndOptionalUnconfiguredState(t *testing.T) {
	deps := setupTestDependencies()
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: false, Config: config.Default()}, nil
	}
	deps.RTKStatus = func(context.Context) (setupIntegrationObservation, error) {
		t.Fatal("integration status must not run before configuration exists")
		return setupIntegrationObservation{}, nil
	}
	deps.CodeGraphStatus = deps.RTKStatus
	deps.CFTunnelStatus = deps.RTKStatus
	service := &SetupService{deps: deps}

	inventory := service.Inspect(t.Context())
	if inventory.Platform != "linux" || inventory.Arch != "amd64" || inventory.WSLDistribution != "Ubuntu" {
		t.Fatalf("environment=%#v", inventory)
	}
	if len(inventory.Steps) != 4 {
		t.Fatalf("steps=%#v", inventory.Steps)
	}
	want := []struct {
		id         string
		importance SetupImportance
	}{
		{SetupStepCoreRuntime, SetupRequired},
		{SetupStepIntegrationRTK, SetupRecommended},
		{SetupStepIntegrationCodeGraph, SetupRecommended},
		{SetupStepIntegrationCFTunnel, SetupOptional},
	}
	for index, expected := range want {
		step := inventory.Steps[index]
		if step.ID != expected.id || step.Importance != expected.importance || !step.Idempotent {
			t.Fatalf("step[%d]=%#v", index, step)
		}
		if index > 0 && step.State != SetupUnconfigured {
			t.Fatalf("optional/recommended pre-config step[%d]=%#v", index, step)
		}
	}
}

func TestSetupCoreReusesExternalInstallAndRepeatedExecuteIsNoop(t *testing.T) {
	deps := setupTestDependencies()
	configured, running := false, false
	initializeCalls, runtimeCalls, installCalls := 0, 0, 0
	deps.Installation = func() (InstallationOverview, error) {
		return InstallationOverview{Detection: install.Detection{Method: install.MethodHomebrew, Executable: "/opt/homebrew/bin/cm"}}, nil
	}
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: configured, Config: config.Default()}, nil
	}
	deps.Runtime = func(context.Context) (runtimecontrol.RuntimeStatus, bool, error) {
		return runtimecontrol.RuntimeStatus{}, running, nil
	}
	deps.Install = func(context.Context, InstallCurrentOptions) (InstallCurrentResult, error) {
		installCalls++
		return InstallCurrentResult{}, nil
	}
	deps.Initialize = func(InitOptions) (InitResult, error) {
		initializeCalls++
		configured = true
		return InitResult{MCPToken: "raw-mcp-secret", AdminToken: "raw-admin-secret"}, nil
	}
	deps.RuntimeUp = func(context.Context) (RuntimeActionResult, error) {
		runtimeCalls++
		running = true
		return RuntimeActionResult{Action: "up", Changed: true}, nil
	}
	service := &SetupService{deps: deps}

	first, err := service.Execute(t.Context(), SetupStepCoreRuntime)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Succeeded || !first.Step.Ready {
		t.Fatalf("first=%#v", first)
	}
	if installCalls != 0 || initializeCalls != 1 || runtimeCalls != 1 {
		t.Fatalf("install=%d initialize=%d runtime=%d", installCalls, initializeCalls, runtimeCalls)
	}
	second, err := service.Execute(t.Context(), SetupStepCoreRuntime)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Succeeded || !second.Step.Ready || installCalls != 0 || initializeCalls != 1 || runtimeCalls != 1 {
		t.Fatalf("second=%#v calls=(%d,%d,%d)", second, installCalls, initializeCalls, runtimeCalls)
	}
}

func TestSetupCoreReusesExistingStandaloneInstallWithoutOverwrite(t *testing.T) {
	deps := setupTestDependencies()
	configured, running := false, false
	installCalls, initializeCalls, runtimeCalls := 0, 0, 0
	deps.Installation = func() (InstallationOverview, error) {
		return InstallationOverview{Detection: install.Detection{Method: install.MethodStandalone, Executable: "/opt/codemcp/cm"}}, nil
	}
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: configured, Config: config.Default()}, nil
	}
	deps.Runtime = func(context.Context) (runtimecontrol.RuntimeStatus, bool, error) {
		return runtimecontrol.RuntimeStatus{}, running, nil
	}
	deps.Install = func(context.Context, InstallCurrentOptions) (InstallCurrentResult, error) {
		installCalls++
		return InstallCurrentResult{}, nil
	}
	deps.Initialize = func(InitOptions) (InitResult, error) {
		initializeCalls++
		configured = true
		return InitResult{}, nil
	}
	deps.RuntimeUp = func(context.Context) (RuntimeActionResult, error) {
		runtimeCalls++
		running = true
		return RuntimeActionResult{Action: "up", Changed: true}, nil
	}
	service := &SetupService{deps: deps}

	result, err := service.Execute(t.Context(), SetupStepCoreRuntime)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Succeeded || !result.Step.Ready {
		t.Fatalf("result=%#v", result)
	}
	if installCalls != 0 || initializeCalls != 1 || runtimeCalls != 1 {
		t.Fatalf("install=%d initialize=%d runtime=%d", installCalls, initializeCalls, runtimeCalls)
	}
}

func TestSetupCoreDelegatesCanonicalInstallAndNeverProjectsInitSecrets(t *testing.T) {
	deps := setupTestDependencies()
	configured, running, installed := false, false, false
	installCalls := 0
	deps.Installation = func() (InstallationOverview, error) {
		if installed {
			return InstallationOverview{Detection: install.Detection{Method: install.MethodDirect, Executable: "/managed/cm"}}, nil
		}
		return InstallationOverview{Detection: install.Detection{Method: install.MethodUnknown}}, nil
	}
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: configured, Config: config.Default()}, nil
	}
	deps.Runtime = func(context.Context) (runtimecontrol.RuntimeStatus, bool, error) {
		return runtimecontrol.RuntimeStatus{}, running, nil
	}
	deps.Install = func(_ context.Context, options InstallCurrentOptions) (InstallCurrentResult, error) {
		installCalls++
		if !options.SkipMissingIntegrations {
			t.Fatal("setup install must leave managed integrations to independent setup steps")
		}
		options.Observe(InstallCutoverEvent{Stage: "configure", State: "running", Message: "initializing"})
		installed, configured, running = true, true, true
		return InstallCurrentResult{Setup: InstallSetupResult{
			Initialized: true, MCPToken: "mcp-super-secret", AdminToken: "admin-super-secret",
		}}, nil
	}
	service := &SetupService{deps: deps}

	result, err := service.Execute(t.Context(), SetupStepCoreRuntime)
	if err != nil {
		t.Fatal(err)
	}
	if installCalls != 1 || !result.Succeeded || !result.Step.Ready || len(result.Progress) < 2 {
		t.Fatalf("result=%#v installCalls=%d", result, installCalls)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"mcp-super-secret", "admin-super-secret"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("setup response leaked %q: %s", secret, encoded)
		}
	}
}

func TestSetupIntegrationDelegatesExistingProvisioningAuthority(t *testing.T) {
	deps := setupTestDependencies()
	cfg := config.Default()
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: true, Config: cfg}, nil
	}
	verified := false
	deps.RTKStatus = func(context.Context) (setupIntegrationObservation, error) {
		return setupIntegrationObservation{
			Enabled: true, Verified: verified, Existing: verified, ManagedSupported: true,
		}, nil
	}
	ensureCalls := 0
	deps.RTKEnsure = func(_ context.Context, options IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
		ensureCalls++
		options.Observe(IntegrationEnsureEvent{Integration: "rtk", Phase: "install", State: "running", Message: "installing"})
		verified = true
		return IntegrationEnsureResult{Integration: "rtk", State: "available"}, nil
	}
	service := &SetupService{deps: deps}

	result, err := service.Execute(t.Context(), SetupStepIntegrationRTK)
	if err != nil {
		t.Fatal(err)
	}
	if ensureCalls != 1 || !result.Succeeded || !result.Step.Ready || result.Step.State != SetupReady {
		t.Fatalf("result=%#v ensureCalls=%d", result, ensureCalls)
	}
	if len(result.Progress) != 2 || !result.Progress[len(result.Progress)-1].Terminal {
		t.Fatalf("progress=%#v", result.Progress)
	}
}

func TestSetupOptionalUnconfiguredIsNotFailureOrPersistedSkip(t *testing.T) {
	deps := setupTestDependencies()
	cfg := config.Default()
	cfg.Telegram.Enabled = false
	cfg.Telegram.LogsMiniApp.Enabled = false
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: true, Config: cfg}, nil
	}
	deps.CFTunnelStatus = func(context.Context) (setupIntegrationObservation, error) {
		t.Fatal("optional tunnel status must not be required while its consumer is disabled")
		return setupIntegrationObservation{}, nil
	}
	service := &SetupService{deps: deps}

	verification, err := service.Verify(t.Context(), SetupStepIntegrationCFTunnel)
	if err != nil {
		t.Fatal(err)
	}
	if verification.Verified || verification.Step.State != SetupUnconfigured || verification.Step.Importance != SetupOptional {
		t.Fatalf("verification=%#v", verification)
	}
	if len(verification.Step.Diagnostics) != 0 {
		t.Fatalf("optional unconfigured step reported failure: %#v", verification.Step.Diagnostics)
	}
}

func TestSetupFailureIsBoundedRetryableDiagnostic(t *testing.T) {
	deps := setupTestDependencies()
	cfg := config.Default()
	deps.Config = func() (config.Inspection, error) {
		return config.Inspection{Exists: true, Config: cfg}, nil
	}
	deps.CodeGraphStatus = func(context.Context) (setupIntegrationObservation, error) {
		return setupIntegrationObservation{Enabled: true, ManagedSupported: true}, nil
	}
	deps.CodeGraphEnsure = func(context.Context, IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
		return IntegrationEnsureResult{}, &setupTestError{message: strings.Repeat("x", 900)}
	}
	service := &SetupService{deps: deps}

	result, err := service.Execute(t.Context(), SetupStepIntegrationCodeGraph)
	if err != nil {
		t.Fatal(err)
	}
	if result.Succeeded || result.Step.State != SetupFailed || !result.Step.Retryable || len(result.Step.Diagnostics) == 0 {
		t.Fatalf("result=%#v", result)
	}
	last := result.Step.Diagnostics[len(result.Step.Diagnostics)-1]
	if !last.Retryable || len(last.Message) > 512 {
		t.Fatalf("diagnostic=%#v", last)
	}
}

type setupTestError struct{ message string }

func (err *setupTestError) Error() string { return err.message }
