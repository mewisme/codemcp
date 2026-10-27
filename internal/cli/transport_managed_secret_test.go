package cli

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestCloudflareManagedConnectorTokenSecretCommands(t *testing.T) {
	root := isolateProtectedInputCLI(t)
	payload, err := json.Marshal(map[string]string{"a": "account", "t": "2bfc84a2-8393-46b7-b3f5-56f7c778a311", "s": base64.StdEncoding.EncodeToString([]byte("connector-data"))})
	if err != nil {
		t.Fatal(err)
	}
	secret := base64.StdEncoding.EncodeToString(payload)
	t.Setenv("CM_SECRET_CLOUDFLARE_TEST_CONNECTOR", secret)
	stdout, stderr, err := executeProtectedInputCLI(root, nil, "transport", "cloudflare", "managed", "token", "set", "--from-env", "CM_SECRET_CLOUDFLARE_TEST_CONNECTOR")
	if err != nil {
		t.Fatalf("set connector: %v %s", err, stderr)
	}
	if strings.Contains(stdout+stderr, secret) {
		t.Fatal("connector token leaked into output")
	}
	stored, err := secretstore.New(root).Get(config.CloudflareManagedSecretName)
	if err != nil || stored != secret {
		t.Fatalf("connector token not stored: %v", err)
	}
	t.Setenv("CM_SECRET_CLOUDFLARE_TEST_CONNECTOR", "")
	_, _, err = executeProtectedInputCLI(root, nil, "transport", "cloudflare", "managed", "token", "remove")
	if err != nil {
		t.Fatalf("remove connector: %v", err)
	}
	if _, err := secretstore.New(root).Get(config.CloudflareManagedSecretName); err != secretstore.ErrNotFound {
		t.Fatalf("token was not removed: %v", err)
	}
}
