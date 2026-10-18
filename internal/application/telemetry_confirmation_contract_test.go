package application

import (
	"context"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
)

func telemetryConfirmationFixture(t *testing.T) (*Dispatcher, *TelemetryService) {
	t.Helper()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := configformat.SetRootPath(""); err != nil {
			t.Error(err)
		}
	})
	cfg := config.Default()
	cfg.Telemetry.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	service := NewTelemetryService()
	service.Endpoint = func() string { return telemetryTestEndpoint }
	service.Identity.Root = func() string { return root }
	dispatcher := NewDispatcher()
	if err := BindTelemetryOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	return dispatcher, service
}

func TestTelemetryMutationsConfirmPersistedPreferenceThroughGoReadback(t *testing.T) {
	dispatcher, service := telemetryConfirmationFixture(t)
	ctx := context.Background()
	for _, step := range []struct {
		operation capability.ID
		enabled   bool
	}{
		{capability.TelemetryDisable, false},
		{capability.TelemetryEnable, true},
	} {
		mutated, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: step.operation})
		if err != nil {
			t.Fatal(err)
		}
		ack, ok := mutated.Value.(TelemetryStatus)
		if !ok || ack.PersistedEnabled != step.enabled {
			t.Fatalf("mutation %s acknowledgement=%#v", step.operation, mutated.Value)
		}
		read, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.TelemetryStatus})
		if err != nil {
			t.Fatal(err)
		}
		status, ok := read.Value.(TelemetryStatus)
		if !ok || status.PersistedEnabled != step.enabled || status.EffectiveEnabled != step.enabled {
			t.Fatalf("mutation %s readback=%#v", step.operation, read.Value)
		}
		persisted, err := config.Load()
		if err != nil || persisted.Telemetry.Enabled != step.enabled {
			t.Fatalf("mutation %s persisted=%#v err=%v", step.operation, persisted.Telemetry, err)
		}
	}
	_ = service
}

func TestTelemetryMutationReadbackDifferentiatesEnvironmentOverride(t *testing.T) {
	dispatcher, _ := telemetryConfirmationFixture(t)
	t.Setenv(config.TelemetryEnv, "1")
	ctx := context.Background()
	mutated, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.TelemetryDisable})
	if err != nil {
		t.Fatal(err)
	}
	ack := mutated.Value.(TelemetryStatus)
	if ack.PersistedEnabled || !ack.EffectiveEnabled || !ack.EnvironmentOverride || ack.Source != config.TelemetrySourceEnv {
		t.Fatalf("unexpected environment override acknowledgement: %#v", ack)
	}
	read, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.TelemetryStatus})
	if err != nil {
		t.Fatal(err)
	}
	status := read.Value.(TelemetryStatus)
	if status != ack {
		t.Fatalf("Go readback diverges from acknowledged state: ack=%#v readback=%#v", ack, status)
	}
	persisted, err := config.Load()
	if err != nil || persisted.Telemetry.Enabled {
		t.Fatalf("environment override must not replace persisted preference: %#v err=%v", persisted.Telemetry, err)
	}
}

func TestTelemetryMutationFailurePreservesPersistedPreference(t *testing.T) {
	dispatcher, service := telemetryConfirmationFixture(t)
	service.LoadConfig = func(context.Context) (config.Config, error) {
		return config.Config{}, errors.New("blocked")
	}
	_, err := dispatcher.Dispatch(context.Background(), DispatchRequest{Operation: capability.TelemetryDisable})
	if err == nil {
		t.Fatal("expected mutation failure")
	}
	persisted, err := config.Load()
	if err != nil || !persisted.Telemetry.Enabled {
		t.Fatalf("failed mutation changed preference: %#v err=%v", persisted.Telemetry, err)
	}
}
