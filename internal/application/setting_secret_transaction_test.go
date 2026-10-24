package application

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	typesafeintegration "go.mewis.me/codemcp/internal/integrations/typesafe"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestManagedCredentialSettingsHonorConfigMutationFence(t *testing.T) {
	for _, test := range []struct {
		key   string
		value string
	}{
		{key: "telegram.token", value: "123456:serialized-telegram-token"},
		{key: "integrations.typesafe.api_key", value: "serialized-typesafe-token"},
	} {
		t.Run(test.key, func(t *testing.T) {
			isolateSettingServiceConfig(t)
			restore := secretstore.UseMemoryForTesting()
			defer restore()
			service := NewSettingService()
			staticSettingTransactionMu.Lock()
			locked := true
			defer func() {
				if locked {
					staticSettingTransactionMu.Unlock()
				}
			}()
			started := make(chan struct{})
			finished := make(chan error, 1)
			go func() {
				close(started)
				_, err := service.Set(context.Background(), test.key, test.value)
				finished <- err
			}()
			<-started
			select {
			case err := <-finished:
				t.Fatalf("credential mutation bypassed the configuration transaction fence: %v", err)
			case <-time.After(60 * time.Millisecond):
			}
			staticSettingTransactionMu.Unlock()
			locked = false
			select {
			case err := <-finished:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("credential mutation did not resume after the transaction fence opened")
			}
		})
	}
}

func TestManagedCredentialMutationsRefuseMissingOrInvalidConfiguration(t *testing.T) {
	for _, fixture := range []string{"missing", "invalid"} {
		for _, key := range []string{"telegram.token", "integrations.typesafe.api_key"} {
			t.Run(fixture+"/"+key, func(t *testing.T) {
				root := t.TempDir()
				t.Setenv(configformat.EnvConfigDir, root)
				if err := configformat.SetRootPath(""); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = configformat.SetRootPath("") })
				if fixture == "invalid" {
					if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{invalid"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				changes := []SettingChange{{Key: key, Value: "rejected-secret"}}
				service := NewSettingService()
				if err := service.ValidateApply(t.Context(), changes); err == nil {
					t.Fatal("validation permitted credential write without valid configuration")
				}
				if _, err := service.Apply(t.Context(), changes); err == nil {
					t.Fatal("credential write permitted without valid configuration")
				}
				if _, err := service.Unset(t.Context(), key); err == nil {
					t.Fatal("credential clear permitted without valid configuration")
				}
				var readErr error
				if key == "telegram.token" {
					_, readErr = readTelegramToken()
				} else {
					_, readErr = typesafeintegration.LoadAPIKey(config.RootPath())
				}
				if !errors.Is(readErr, secretstore.ErrNotFound) {
					t.Fatalf("rejected operation modified a credential: %v", readErr)
				}
			})
		}
	}
}

func TestBlankCredentialSettingNeverClearsPersistedSecret(t *testing.T) {
	for _, test := range []struct {
		key   string
		value string
		read  func() (string, error)
	}{
		{key: "telegram.token", value: "123456:nonempty-telegram-token", read: readTelegramToken},
		{key: "integrations.typesafe.api_key", value: "nonempty-typesafe-token", read: func() (string, error) {
			return typesafeintegration.LoadAPIKey(config.RootPath())
		}},
	} {
		t.Run(test.key, func(t *testing.T) {
			isolateSettingServiceConfig(t)
			restore := secretstore.UseMemoryForTesting()
			defer restore()
			service := NewSettingService()
			if _, err := service.Set(t.Context(), test.key, test.value); err != nil {
				t.Fatal(err)
			}
			if _, err := service.Set(t.Context(), test.key, ""); err == nil {
				t.Fatal("blank credential setting was accepted without explicit clear")
			}
			stored, err := test.read()
			if err != nil || stored != test.value {
				t.Fatal("rejected blank credential setting altered a committed credential")
			}
		})
	}
}
