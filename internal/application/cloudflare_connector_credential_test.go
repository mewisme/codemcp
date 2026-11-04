package application

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func cloudflareConnectorFixtureToken(t *testing.T) string {
	t.Helper()
	data, err := json.Marshal(map[string]string{
		"a": "account",
		"t": "2bfc84a2-8393-46b7-b3f5-56f7c778a311",
		"s": base64.StdEncoding.EncodeToString([]byte("connector-fixture-data")),
	})
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(data)
}

func TestCloudflareConnectorApplicationCredentialGuardsAndLifecycle(t *testing.T) {
	root := t.TempDir()
	value := cloudflareConnectorFixtureToken(t)
	if err := SetCloudflareManagedConnectorCredential(t.Context(), root, value); err == nil {
		t.Fatal("connector Set accepted missing or invalid config")
	}
	if _, err := secretstore.New(root).Get(config.CloudflareManagedSecretName); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("failed Set mutated released SecretStore: %v", err)
	}
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_CLOUDFLARE_MANAGED_TEST"
	if err := config.SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	if err := SetCloudflareManagedConnectorCredential(t.Context(), root, "malformed-secret-value"); err == nil {
		t.Fatal("managed connector Set accepted malformed Cloudflare token")
	}
	if err := SetCloudflareManagedConnectorCredential(t.Context(), root, value); err != nil {
		t.Fatal(err)
	}
	configured, err := CloudflareManagedConnectorCredentialConfigured(root)
	if err != nil || !configured {
		t.Fatalf("connector credential state not reported: configured=%t err=%v", configured, err)
	}
	t.Setenv("CM_SECRET_CLOUDFLARE_MANAGED_TEST", value)
	if err := ClearCloudflareManagedConnectorCredential(t.Context(), root); err == nil ||
		!strings.Contains(err.Error(), "CM_SECRET_CLOUDFLARE_MANAGED_TEST") {
		t.Fatalf("connector Clear bypassed reimport prevention: %v", err)
	}
	if stored, err := secretstore.New(root).Get(config.CloudflareManagedSecretName); err != nil || stored != value {
		t.Fatalf("failed Clear changed connector credential: %v", err)
	}
	t.Setenv("CM_SECRET_CLOUDFLARE_MANAGED_TEST", "")
	if err := ClearCloudflareManagedConnectorCredential(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	configured, err = CloudflareManagedConnectorCredentialConfigured(root)
	if err != nil || configured {
		t.Fatalf("cleared connector still reported configured: configured=%t err=%v", configured, err)
	}
	if _, err := secretstore.New(root).Get(config.CloudflareManagedSecretName); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("connector credential remained in released file store after explicit clear: %v", err)
	}
}

func TestCloudflareConnectorApplicationCredentialMutationUsesConfigFence(t *testing.T) {
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	token := cloudflareConnectorFixtureToken(t)
	started := make(chan struct{})
	finished := make(chan error, 1)
	err := config.WithRootTransaction(root, func() error {
		go func() {
			close(started)
			finished <- SetCloudflareManagedConnectorCredential(context.Background(), root, token)
		}()
		<-started
		select {
		case err := <-finished:
			t.Fatalf("connector mutation bypassed config root fence: %v", err)
		case <-time.After(90 * time.Millisecond):
		}
		if _, err := os.Stat(filepath.Join(root, "state", "secrets", ".master.key")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("connector mutation started under an owned config transaction lock: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("connector mutation did not resume after config transaction released")
	}
	if stored, err := secretstore.New(root).Get(config.CloudflareManagedSecretName); err != nil || stored != token {
		t.Fatalf("connector mutation did not persist credential after fence: %v", err)
	}
}
