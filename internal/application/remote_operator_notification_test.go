package application

import (
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
)

func TestRemoteOperatorNotificationStatusUsesLiveRuntimeConfig(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	persisted := config.Default()
	persisted.Notifications.Approval.Enabled = true
	persisted.Notifications.Approval.Shell = true
	persisted.Notifications.Approval.Telegram = true
	persisted.Notifications.Completion.Enabled = false
	persisted.Notifications.BackgroundJob.Enabled = false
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
	coordinator := notification.NewCoordinator(notification.CoordinatorOptions{})
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{
		Notifications: coordinator, NotificationConfig: store,
	}); err != nil {
		t.Fatal(err)
	}
	assertNotificationEnabled(t, notificationStatus(t, dispatcher), map[string]bool{
		notification.ProviderDesktop:  true,
		notification.ProviderShell:    false,
		notification.ProviderTelegram: true,
	})

	// The handler must read each fresh runtime snapshot, not a policy cached at bind time.
	_, err := store.Update(func(next config.Config) (config.Config, error) {
		next.Notifications.BackgroundJob.Enabled = false
		next.Notifications.Completion.Enabled = true
		next.Notifications.Completion.Shell = true
		next.Notifications.Completion.Telegram = false
		return next, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	assertNotificationEnabled(t, notificationStatus(t, dispatcher), map[string]bool{
		notification.ProviderDesktop:  true,
		notification.ProviderShell:    true,
		notification.ProviderTelegram: false,
	})
}

func TestRemoteOperatorNotificationStatusFallsBackToPersistedConfig(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Notifications.Approval.Enabled = false
	cfg.Notifications.Completion.Enabled = false
	cfg.Notifications.BackgroundJob.Enabled = true
	cfg.Notifications.BackgroundJob.Shell = true
	cfg.Notifications.BackgroundJob.Telegram = false
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{
		Notifications: notification.NewCoordinator(notification.CoordinatorOptions{}),
	}); err != nil {
		t.Fatal(err)
	}
	assertNotificationEnabled(t, notificationStatus(t, dispatcher), map[string]bool{
		notification.ProviderDesktop:  true,
		notification.ProviderShell:    true,
		notification.ProviderTelegram: false,
	})
}

func TestRemoteOperatorNotificationStatusWithoutCoordinator(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	result := notificationStatus(t, dispatcher)
	if result.Stopped || len(result.Providers) != 0 {
		t.Fatalf("unexpected notification status without coordinator: %#v", result)
	}
}

func notificationStatus(t *testing.T, dispatcher *Dispatcher) notification.StatusSnapshot {
	t.Helper()
	result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.NotificationStatus})
	if err != nil {
		t.Fatal(err)
	}
	status, ok := result.Value.(notification.StatusSnapshot)
	if !ok {
		t.Fatalf("notification status type = %T", result.Value)
	}
	return status
}

func assertNotificationEnabled(t *testing.T, status notification.StatusSnapshot, want map[string]bool) {
	t.Helper()
	got := make(map[string]bool, len(status.Providers))
	for _, provider := range status.Providers {
		got[provider.Provider] = provider.Enabled
	}
	if len(got) != len(want) {
		t.Fatalf("notification providers = %#v; want %#v", got, want)
	}
	for name, expected := range want {
		if enabled, ok := got[name]; !ok || enabled != expected {
			t.Fatalf("notification provider %s enabled = %t (present=%t); want %t: %#v", name, enabled, ok, expected, got)
		}
	}
}
