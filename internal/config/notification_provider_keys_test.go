package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNotificationProviderKeysUseShellAndNoEnabledSuffix(t *testing.T) {
	for _, category := range []string{"approval", "completion", "background_job"} {
		for _, provider := range []string{"shell", "telegram"} {
			key := "notifications." + category + "." + provider
			spec, ok := FieldByKey(key)
			if !ok || spec.Key != key {
				t.Fatalf("missing canonical provider key %s", key)
			}
			value, err := RawValue(Default(), key)
			if err != nil || value != "true" {
				t.Fatalf("default %s = %s, err=%v", key, value, err)
			}
			for _, legacy := range []string{"desktop_enabled", "telegram_enabled"} {
				if _, ok := FieldByKey("notifications." + category + "." + legacy); ok {
					t.Fatalf("legacy notification provider key is still exposed: %s", legacy)
				}
			}
		}
	}
}

func TestNotificationProviderLegacyKeysMigrateWithoutLosingExplicitFalse(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "config.json")
	legacy := `{
		"notifications": {
			"approval": {"enabled": true, "desktop_enabled": false, "telegram_enabled": false},
			"completion": {"enabled": true, "desktop_enabled": false, "telegram_enabled": true},
			"background_job": {"enabled": false, "desktop_enabled": true, "telegram_enabled": false}
		}
	}`
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Notifications.Approval.Shell || loaded.Notifications.Approval.Telegram ||
		loaded.Notifications.Completion.Shell || !loaded.Notifications.Completion.Telegram ||
		!loaded.Notifications.BackgroundJob.Shell || loaded.Notifications.BackgroundJob.Telegram {
		t.Fatalf("legacy provider preferences changed: %#v", loaded.Notifications)
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, old := range []string{"desktop_enabled", "telegram_enabled"} {
		if strings.Contains(string(saved), old) {
			t.Fatalf("migrated configuration still contains %s", old)
		}
	}
	for _, canonical := range []string{`"shell"`, `"telegram"`} {
		if !strings.Contains(string(saved), canonical) {
			t.Fatalf("migrated configuration missing %s", canonical)
		}
	}
	reloaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Notifications != loaded.Notifications {
		t.Fatalf("notification preferences changed after reload: %#v != %#v", reloaded.Notifications, loaded.Notifications)
	}
}

func TestNotificationProviderLegacyCanonicalCollisionUsesCanonicalValue(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"notifications":{"approval":{"desktop_enabled":false,"shell":true}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadAt(root)
	if err != nil || !cfg.Notifications.Approval.Shell {
		t.Fatalf("canonical shell preference lost: %#v, %v", cfg.Notifications.Approval, err)
	}
	data, err := os.ReadFile(filepath.Join(root, "config.json"))
	if err != nil || strings.Contains(string(data), "desktop_enabled") {
		t.Fatalf("legacy key was not cleaned: %s, %v", data, err)
	}
}
