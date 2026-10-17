package desktoptransport

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
	producttelemetry "go.mewis.me/codemcp/internal/telemetry/product"
)

func observabilityDispatcher(t *testing.T, services application.RemoteOperatorServices) *application.Dispatcher {
	t.Helper()
	dispatcher := application.NewDispatcher()
	if err := application.BindTelemetryOperations(dispatcher, &application.TelemetryService{
		LoadConfig: application.LoadConfig,
		Source:     config.Source,
		Endpoint:   func() string { return "https://telemetry.example/v1/products/codemcp/events" },
		Identity:   &producttelemetry.IdentityStore{Root: func() string { return os.Getenv("CM_CONFIG_DIR") }},
	}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRemoteOperatorOperations(dispatcher, services); err != nil {
		t.Fatal(err)
	}
	return dispatcher
}

func observabilityRead(t *testing.T, dispatcher *application.Dispatcher, id capability.ID) any {
	t.Helper()
	value, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("%s read: %v", id, err)
	}
	return value
}

func TestDesktopObservabilityReadTypedOwnerPayloadAndCapability(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	t.Setenv(config.TelemetryEnv, "")
	cfg := config.Default()
	cfg.Telemetry.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	dispatcher := observabilityDispatcher(t, application.RemoteOperatorServices{
		Notifications: notification.NewCoordinator(notification.CoordinatorOptions{}),
	})
	for _, id := range []capability.ID{capability.TelemetryStatus, capability.NotificationStatus} {
		spec, ok := capability.Lookup(id)
		if !ok || spec.Kind != capability.KindQuery || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || !dispatcher.Bound(id) {
			t.Fatalf("%s must be a bound operator query: %#v", id, spec)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s must allow unconfirmed Desktop reads: %#v", id, contract)
		}
	}
	telemetry, ok := observabilityRead(t, dispatcher, capability.TelemetryStatus).(application.TelemetryStatus)
	if !ok || !telemetry.PersistedEnabled || !telemetry.EffectiveEnabled || !telemetry.EndpointAvailable || telemetry.IdentityPresent {
		t.Fatalf("typed telemetry owner response: %#v", telemetry)
	}
	providers, ok := observabilityRead(t, dispatcher, capability.NotificationStatus).(notification.StatusSnapshot)
	if !ok || providers.Stopped || len(providers.Providers) != 3 {
		t.Fatalf("typed notification coordinator response: %#v", providers)
	}
	for _, provider := range providers.Providers {
		if provider.Registered || provider.Available || provider.Health != notification.ProviderHealthUnavailable {
			t.Fatalf("unregistered notification owner incorrectly healthy: %#v", provider)
		}
	}
}

func TestDesktopObservabilityTelemetryEffectiveOverrideAndReadOnly(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv(config.TelemetryEnv, "1")
	cfg := config.Default()
	cfg.Telemetry.Enabled = false
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	dispatcher := observabilityDispatcher(t, application.RemoteOperatorServices{})
	before, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		value := observabilityRead(t, dispatcher, capability.TelemetryStatus)
		status, ok := value.(application.TelemetryStatus)
		if !ok || status.PersistedEnabled || !status.EffectiveEnabled || status.Source != config.TelemetrySourceEnv || !status.EnvironmentOverride || status.IdentityPresent {
			t.Fatalf("effective telemetry override not owner-reported: %#v", value)
		}
	}
	after, err := config.Load()
	if err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("telemetry status mutated persisted config: %v", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if bytes.Contains([]byte(entry.Name()), []byte("identity")) {
			t.Fatalf("read created telemetry identity: %q", entry.Name())
		}
	}
}

func TestDesktopObservabilityNotificationLivePersistedAndUnavailable(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	persisted := config.Default()
	persisted.Notifications.Approval.Enabled = true
	persisted.Notifications.Approval.Shell = true
	if err := config.Save(persisted); err != nil {
		t.Fatal(err)
	}
	live := config.Default()
	live.Notifications.Approval.Enabled = false
	live.Notifications.Completion.Enabled = false
	live.Notifications.BackgroundJob.Enabled = true
	live.Notifications.BackgroundJob.Shell = false
	live.Notifications.BackgroundJob.Telegram = true
	store := config.NewRuntimeStore(live)
	dispatcher := observabilityDispatcher(t, application.RemoteOperatorServices{
		Notifications: notification.NewCoordinator(notification.CoordinatorOptions{}), NotificationConfig: store,
	})
	check := func(dispatcher *application.Dispatcher, want map[string]bool) {
		t.Helper()
		value := observabilityRead(t, dispatcher, capability.NotificationStatus)
		status, ok := value.(notification.StatusSnapshot)
		if !ok || len(status.Providers) != len(want) {
			t.Fatalf("notification owner payload: %#v", value)
		}
		for _, provider := range status.Providers {
			if provider.Enabled != want[provider.Provider] {
				t.Fatalf("%s enabled=%t want=%t", provider.Provider, provider.Enabled, want[provider.Provider])
			}
		}
	}
	check(dispatcher, map[string]bool{"desktop": true, "shell": false, "telegram": true})
	if _, err := store.Update(func(cfg config.Config) (config.Config, error) {
		cfg.Notifications.BackgroundJob.Telegram = false
		cfg.Notifications.Approval.Telegram = false
		cfg.Notifications.Completion.Enabled = true
		cfg.Notifications.Completion.Shell = true
		cfg.Notifications.Completion.Telegram = false
		return cfg, nil
	}); err != nil {
		t.Fatal(err)
	}
	check(dispatcher, map[string]bool{"desktop": true, "shell": true, "telegram": false})
	check(observabilityDispatcher(t, application.RemoteOperatorServices{
		Notifications: notification.NewCoordinator(notification.CoordinatorOptions{}),
	}), map[string]bool{"desktop": true, "shell": true, "telegram": true})
	value := observabilityRead(t, observabilityDispatcher(t, application.RemoteOperatorServices{}), capability.NotificationStatus)
	unavailable, ok := value.(notification.StatusSnapshot)
	if !ok || unavailable.Stopped || len(unavailable.Providers) != 0 {
		t.Fatalf("nil coordinator must remain unobserved: %#v", value)
	}
	loaded, err := config.Load()
	if err != nil || !reflect.DeepEqual(loaded, persisted) {
		t.Fatalf("notification reads changed persisted config: %v", err)
	}
}

func TestDesktopObservabilityReadsRejectMalformedEnvelopeAndUnbound(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dispatcher := observabilityDispatcher(t, application.RemoteOperatorServices{})
	for _, id := range []capability.ID{capability.TelemetryStatus, capability.NotificationStatus} {
		t.Run(string(id), func(t *testing.T) {
			for _, wire := range []json.RawMessage{
				json.RawMessage(`{"input":{}} trailing`),
				json.RawMessage(`{"interface":"mcp"}`),
				json.RawMessage(`{"authorization":"operator"}`),
				json.RawMessage(`{"confirmed":"true"}`),
				json.RawMessage(`{"input":{broken}}`),
			} {
				value, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), wire)
				if value != nil || application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
					t.Fatalf("malformed %s dispatched: value=%#v err=%v", id, value, err)
				}
			}
			value, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), string(id), nil)
			if value != nil || application.ErrorCodeOf(err) != application.ErrorUnsupported {
				t.Fatalf("unbound %s dispatched: value=%#v err=%v", id, value, err)
			}
		})
	}
}
