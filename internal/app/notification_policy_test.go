package app

import (
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
)

func TestShellNotificationPolicyRequiresLiveAndPersistedPermission(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())

	tests := []struct {
		name  string
		kind  notification.Kind
		allow func(*config.Config, bool)
	}{
		{"approval", notification.KindApprovalPending, func(cfg *config.Config, value bool) {
			cfg.Notifications.Approval.Enabled = true
			cfg.Notifications.Approval.Shell = value
		}},
		{"completion", notification.KindCompletionAccepted, func(cfg *config.Config, value bool) {
			cfg.Notifications.Completion.Enabled = true
			cfg.Notifications.Completion.Shell = value
		}},
		{"background", notification.KindBackgroundJobFinished, func(cfg *config.Config, value bool) {
			cfg.Notifications.BackgroundJob.Enabled = true
			cfg.Notifications.BackgroundJob.Shell = value
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			for _, permissions := range []struct {
				live, disk, want bool
			}{
				{true, true, true},
				{true, false, false},
				{false, true, false},
				{false, false, false},
			} {
				live, persisted := config.Default(), config.Default()
				tc.allow(&live, permissions.live)
				tc.allow(&persisted, permissions.disk)
				if err := config.Save(persisted); err != nil {
					t.Fatal(err)
				}
				app := &App{Config: config.NewRuntimeStore(live)}
				if got := app.shellNotificationAllowed(notification.Message{Kind: tc.kind}); got != permissions.want {
					t.Fatalf("kind=%s live=%t persisted=%t: allowed=%t want=%t", tc.kind, permissions.live, permissions.disk, got, permissions.want)
				}
			}
		})
	}
}

func TestShellNotificationPolicyRejectsUnknownAndDisabledCategories(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	app := &App{Config: config.NewRuntimeStore(cfg)}
	if app.shellNotificationAllowed(notification.Message{Kind: "future.notification"}) {
		t.Fatal("unknown notification kind must be suppressed")
	}
	if app.shellNotificationAllowed(notification.Message{Kind: notification.KindBackgroundJobFinished}) {
		t.Fatal("disabled background category must be suppressed")
	}
}

func TestBootstrapNotificationStatusUsesRuntimeConfiguration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	persisted := config.Default()
	if err := config.Save(persisted); err != nil {
		t.Fatal(err)
	}
	live := persisted
	live.Notifications.Approval.Shell = false
	live.Notifications.Completion.Shell = false
	live.Notifications.BackgroundJob.Shell = false
	app, err := New(live)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.Stop() })
	result, err := app.Operations.Dispatch(t.Context(), application.DispatchRequest{Operation: capability.NotificationStatus})
	if err != nil {
		t.Fatal(err)
	}
	status, ok := result.Value.(notification.StatusSnapshot)
	if !ok {
		t.Fatalf("unexpected status type %T", result.Value)
	}
	for _, provider := range status.Providers {
		if provider.Provider == notification.ProviderShell && provider.Enabled {
			t.Fatal("notification.status reported persisted shell preference instead of running policy")
		}
	}
}
