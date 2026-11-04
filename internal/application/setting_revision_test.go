package application

import (
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestTypedSettingCASRejectsStaleGeneration(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	original, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	value := strconv.FormatBool(!original.Telemetry.Enabled)
	result, err := service.ApplyAtRevision(t.Context(), generation, []SettingChange{
		{Key: "telemetry.enabled", Value: value},
	})
	if err != nil || result.Revision != generation+1 {
		t.Fatalf("typed setting CAS result=%#v err=%v", result, err)
	}
	persisted, err := config.Load()
	if err != nil || persisted.Telemetry.Enabled == original.Telemetry.Enabled {
		t.Fatalf("typed setting change was not saved: %v", err)
	}
	if _, err := service.ApplyAtRevision(t.Context(), generation, []SettingChange{
		{Key: "telemetry.enabled", Value: strconv.FormatBool(original.Telemetry.Enabled)},
	}); !errors.Is(err, config.ErrConfigRevisionConflict) {
		t.Fatalf("stale typed setting CAS was accepted: %v", err)
	}
}

func TestTypedSettingCASConsumesRevisionOnNoOp(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	current, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	change := []SettingChange{{Key: "telemetry.enabled", Value: strconv.FormatBool(current.Telemetry.Enabled)}}
	result, err := service.ApplyAtRevision(t.Context(), generation, change)
	if err != nil || result.Revision != generation+1 {
		t.Fatalf("no-op CAS did not consume revision: result=%#v err=%v", result, err)
	}
	if _, err := service.ApplyAtRevision(t.Context(), generation, change); !errors.Is(err, config.ErrConfigRevisionConflict) {
		t.Fatalf("replayed no-op CAS escaped stale revision guard: %v", err)
	}
	if persisted, err := config.Load(); err != nil || persisted.Telemetry.Enabled != current.Telemetry.Enabled {
		t.Fatalf("no-op CAS mutated setting: %v", err)
	}
}

func TestConfigSetDispatcherRevisionCASDoesNotBroadenDesktopAuthority(t *testing.T) {
	isolateSettingServiceConfig(t)
	dispatcher := NewDispatcher()
	if err := BindSettingOperations(dispatcher, NewSettingService()); err != nil {
		t.Fatal(err)
	}
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	current, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	input := ConfigSetInput{
		Action: "set", Key: "telemetry.enabled", Value: strconv.FormatBool(!current.Telemetry.Enabled),
		CheckRevision: true, ExpectedRevision: generation,
	}
	if _, err := dispatcher.Dispatch(WithOperationInterface(t.Context(), OperationInterfaceDesktop), DispatchRequest{
		Operation: capability.ConfigSet, Input: ConfigSetInput{
			Action: "set", Key: "integrations.codegraph.enabled", Value: "false",
			ExpectedValue: "true", CheckExpected: true,
			ExpectedRevision: generation, CheckRevision: true,
		},
	}); ErrorCodeOf(err) != ErrorUnsupported {
		t.Fatalf("revision API expanded Desktop settings permissions: %v", err)
	}
	result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{
		Operation: capability.ConfigSet, Input: input,
	})
	if err != nil {
		t.Fatal(err)
	}
	committed, ok := result.Value.(RevisionedSettingApplyResult)
	if !ok || committed.Revision != generation+1 {
		t.Fatalf("dispatcher did not return committed revision: value type %T, value=%#v", result.Value, result.Value)
	}
	if _, err := dispatcher.Dispatch(t.Context(), DispatchRequest{
		Operation: capability.ConfigSet, Input: input,
	}); ErrorCodeOf(err) != ErrorConflict {
		t.Fatalf("stale revision was not surfaced as a dispatcher conflict: %v", err)
	}
}

func TestTypedSettingCASConcurrentClients(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	const writers = 8
	start := make(chan struct{})
	results := make(chan error, writers)
	var group sync.WaitGroup
	for i := 0; i < writers; i++ {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			<-start
			_, err := service.ApplyAtRevision(t.Context(), generation, []SettingChange{
				{Key: "telemetry.enabled", Value: strconv.FormatBool(i%2 == 0)},
			})
			results <- err
		}(i)
	}
	close(start)
	group.Wait()
	close(results)
	success, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			success++
		case errors.Is(err, config.ErrConfigRevisionConflict):
			stale++
		default:
			t.Fatalf("unexpected typed CAS error: %v", err)
		}
	}
	if success != 1 || stale != writers-1 {
		t.Fatalf("typed CAS admitted success=%d stale=%d", success, stale)
	}
	if actual, err := config.Revision(); err != nil || actual != generation+1 {
		t.Fatalf("unexpected concurrent typed revision %d: %v", actual, err)
	}
}

func TestTypedSettingCASDoesNotTreatBlankCredentialAsClear(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.ApplyAtRevision(t.Context(), generation, []SettingChange{
		{Key: "transports.openai.api_key", Value: ""},
	})
	if err == nil {
		t.Fatal("blank credential value was interpreted as an implicit clear")
	}
	if current, err := config.Revision(); err != nil || current != generation {
		t.Fatalf("rejected credential patch changed config revision %d: %v", current, err)
	}
	_, err = service.ApplyAtRevision(t.Context(), generation, []SettingChange{
		{Key: "integrations.typesafe.api_key", Value: "not-an-authorized-json-mutation"},
	})
	if err == nil || !strings.Contains(err.Error(), "separate") && !strings.Contains(err.Error(), "credential-store") {
		t.Fatalf("independent credential authority was accepted: %v", err)
	}
}

func TestTypedSettingCASOnlyClearsCredentialWhenExplicitlyUnset(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	cfg := config.Default()
	cfg.Tunnel.APIKey = "keep-unless-explicitly-unset"
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	generation, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	service := NewSettingService()
	if _, err := service.ApplyAtRevision(t.Context(), generation, []SettingChange{{
		Key: "transports.openai.api_key", Value: "",
	}}); err == nil {
		t.Fatal("blank Set cleared a previously saved runtime credential")
	}
	if actual, err := config.Revision(); err != nil || actual != generation {
		t.Fatalf("blank Set consumed a generation: %d, %v", actual, err)
	}
	res, err := service.ApplyAtRevision(t.Context(), generation, []SettingChange{{
		Key: "transports.openai.api_key", Unset: true,
	}})
	if err != nil || res.Revision != generation+1 {
		t.Fatalf("explicit credential Clear failed: revision=%d err=%v", res.Revision, err)
	}
	reloaded, err := config.Load()
	if err != nil || reloaded.Tunnel.APIKey != "" {
		t.Fatalf("explicitly cleared token remained configured: %v", err)
	}
}
