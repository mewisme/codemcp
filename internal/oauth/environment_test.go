package oauth

import (
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"go.mewis.me/codemcp/internal/secretstore"
)

func TestOAuthClientSecretEnvironmentImportAndInventory(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv("CM_SECRET_OAUTH_TEST_CLIENT", "oauth-client-initial")
	store := NewStore(filepath.Join(root, "oauth.json"))
	cred := Credential{ServerID: "upstream-id", ClientSecretEnvVar: "CM_SECRET_OAUTH_TEST_CLIENT"}
	if err := store.Put(cred); err != nil {
		t.Fatal(err)
	}
	value, err := store.credentialSecret(cred)
	if err != nil || value != "oauth-client-initial" {
		t.Fatalf("initial import failed: %q %v", value, err)
	}
	t.Setenv("CM_SECRET_OAUTH_TEST_CLIENT", "")
	value, err = store.credentialSecret(cred)
	if err != nil || value != "oauth-client-initial" {
		t.Fatalf("stored secret not reused: %q %v", value, err)
	}
	entries, err := store.SecretEntries()
	if err != nil || !slices.Contains(entries, oauthSecretName(cred.ServerID, "client-secret")) {
		t.Fatalf("OAuth client-secret missing from managed inventory: %v %v", entries, err)
	}
	if err := store.Delete(cred.ServerID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.secrets.Get(oauthSecretName(cred.ServerID, "client-secret")); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("deleted OAuth client secret survived: %v", err)
	}
}
