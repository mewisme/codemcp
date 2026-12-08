package desktoptransport

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func protectedTestRoot(t *testing.T) application.InitResult {
	t.Helper()
	restore := secretstore.UseMemoryForTesting()
	t.Cleanup(restore)
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	initialized, err := application.Initialize(application.InitOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return initialized
}

func protectedPayload(t *testing.T, input any, confirmed bool) json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(InvokePayload{Input: encoded, Confirmed: confirmed})
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

func TestProtectedNamesAreExactAndNeverServedByGenericDispatch(t *testing.T) {
	for _, name := range []string{ProtectedLLMCredentialSetRequest, ProtectedMCPRotateRequest, ProtectedConfigMutateRequest, ProtectedTelegramSetupRequest} {
		if !IsProtectedDesktopRequest(name) {
			t.Fatalf("%s must be protected", name)
		}
		if _, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), name, json.RawMessage(`{"confirmed":true}`)); err == nil {
			t.Fatalf("generic dispatcher served protected request %s", name)
		}
	}
	for _, name := range []string{"desktop.", "desktop.operations", "desktop.auth.mcp.rotate.extra", "auth.mcp.rotate", "desktop.config.mutate "} {
		if IsProtectedDesktopRequest(name) {
			t.Fatalf("protected names are exact, not a prefix: %q", name)
		}
	}
}

func TestProtectedMCPRotationReturnsFreshTokenOnlyAfterConfirmationAndRejectsGenericPath(t *testing.T) {
	initialized := protectedTestRoot(t)
	dispatcher := application.NewDispatcher()
	if err := application.BindAuthOperations(dispatcher); err != nil {
		t.Fatal(err)
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.AuthMCPRotate), protectedPayload(t, map[string]any{}, true)); err == nil {
		t.Fatal("generic dispatcher rotated the MCP token")
	}
	if _, err := dispatchDesktopMCPRotate(t.Context(), dispatcher, protectedPayload(t, map[string]any{}, false)); err == nil {
		t.Fatal("unconfirmed rotation succeeded")
	}
	if _, err := dispatchDesktopMCPRotate(t.Context(), dispatcher, protectedPayload(t, map[string]any{"token": "x"}, true)); err == nil {
		t.Fatal("rotation accepted caller supplied material")
	}
	if _, err := dispatchDesktopMCPRotate(t.Context(), nil, protectedPayload(t, map[string]any{}, true)); err == nil {
		t.Fatal("rotation succeeded without an owner")
	}
	unchanged, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if unchanged.HTTP.MCP.Auth.TokenHash == "" {
		t.Fatal("setup lost the MCP credential")
	}
	value, err := dispatchDesktopMCPRotate(t.Context(), dispatcher, protectedPayload(t, map[string]any{}, true))
	if err != nil {
		t.Fatal(err)
	}
	rotation, ok := value.(application.AuthRotationResult)
	if !ok || rotation.Token == "" || rotation.Token == initialized.MCPToken || !rotation.Status.MCPConfigured {
		t.Fatalf("unexpected rotation result: %#v", value)
	}
}

func TestProtectedConfigMutationIsTypedRevisionFencedAndNeverReturnsConfig(t *testing.T) {
	protectedTestRoot(t)
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	revision, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	mutate := func(input map[string]any, confirmed bool) (any, error) {
		return dispatchDesktopConfigMutate(t.Context(), dispatcher, protectedPayload(t, input, confirmed))
	}
	key := "transports.http.mcp.port"
	for name, input := range map[string]map[string]any{
		"unknown key":          {"operation": "config.set", "key": "no.such.setting", "value": "1", "expected_revision": revision},
		"missing revision":     {"operation": "config.set", "key": key, "value": "9123"},
		"patch with key":       {"operation": "config.patch", "key": key, "changes": []map[string]any{{"key": key, "value": "1"}}, "expected_revision": revision},
		"set with changes":     {"operation": "config.set", "key": key, "changes": []map[string]any{{"key": key, "value": "1"}}, "expected_revision": revision},
		"unknown operation":    {"operation": "config.get", "key": key, "expected_revision": revision},
		"unsupported action":   {"operation": "config.set", "action": "reveal", "key": key, "expected_revision": revision},
		"rotate non-rotatable": {"operation": "config.set", "action": "rotate", "key": key},
		"unknown field":        {"operation": "config.set", "key": key, "value": "9123", "expected_revision": revision, "secret_source": "/etc/passwd"},
	} {
		if _, err := mutate(input, true); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
	if _, err := mutate(map[string]any{"operation": "config.set", "key": key, "value": "9123", "expected_revision": revision}, false); err == nil {
		t.Fatal("unconfirmed mutation succeeded")
	}
	if after, _ := config.Revision(); after != revision {
		t.Fatalf("rejected mutations advanced the revision: %d != %d", after, revision)
	}
	value, err := mutate(map[string]any{"operation": "config.set", "key": key, "value": "9123", "expected_revision": revision}, true)
	if err != nil {
		t.Fatal(err)
	}
	result, ok := value.(application.DesktopConfigMutationResult)
	if !ok || result.Revision == nil || *result.Revision != revision+1 || len(result.Settings) != 1 || result.Settings[0].Value != "9123" {
		t.Fatalf("unexpected mutation result: %#v", value)
	}
	encoded, _ := json.Marshal(value)
	if strings.Contains(string(encoded), "token_hash") || strings.Contains(string(encoded), "\"Config\"") {
		t.Fatalf("mutation result exposes configuration: %s", encoded)
	}
	_, err = mutate(map[string]any{"operation": "config.set", "key": key, "value": "9124", "expected_revision": revision}, true)
	var operation *application.OperationError
	if !errors.As(err, &operation) || !operation.Stale {
		t.Fatalf("stale revision must conflict, got %v", err)
	}
	if loaded, _ := config.Load(); loaded.HTTP.MCP.Port != 9123 {
		t.Fatalf("stale write overwrote the persisted value: %d", loaded.HTTP.MCP.Port)
	}
	patched, err := mutate(map[string]any{"operation": "config.patch", "changes": []map[string]any{{"key": key, "value": "9125"}}, "expected_revision": *result.Revision}, true)
	if err != nil || patched.(application.DesktopConfigMutationResult).Revision == nil {
		t.Fatalf("patch failed: %v", err)
	}
	// Generic Desktop JSON can never reach the typed path or write arbitrary keys.
	generic := json.RawMessage(`{"input":{"Key":"` + key + `","Value":"1","CheckRevision":true},"confirmed":true}`)
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ConfigSet), generic); err == nil {
		t.Fatal("generic Desktop config.set wrote a non-CodeGraph key")
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ConfigPatch), generic); err == nil {
		t.Fatal("generic Desktop config.patch was served")
	}
}

func TestLocalConfigMaintenanceRequiresExactTargetConfirmationAndStoppedRuntime(t *testing.T) {
	first := protectedTestRoot(t)
	id, err := LocalTargetID(config.RootPath())
	if err != nil {
		t.Fatal(err)
	}
	initialize := application.Initialize
	if _, err := InitializeLocalConfig(t.Context(), initialize, id, false, false, ""); err == nil {
		t.Fatal("unconfirmed initialization succeeded")
	}
	if _, err := InitializeLocalConfig(t.Context(), initialize, "target_0000000000000000", false, true, ""); err == nil {
		t.Fatal("initialization accepted a different target")
	}
	_, err = InitializeLocalConfig(t.Context(), initialize, id, false, true, "")
	var operation *application.OperationError
	if !errors.As(err, &operation) || operation.Code != application.ErrorConflict {
		t.Fatalf("non-force initialization of an existing configuration must conflict, got %v", err)
	}
	if _, err := InitializeLocalConfig(t.Context(), initialize, id, true, true, "reinitialize"); err == nil {
		t.Fatal("force accepted a wrong confirmation literal")
	}
	before, _ := config.Load()
	forced, err := InitializeLocalConfig(t.Context(), initialize, id, true, true, ConfigReinitializeConfirmation)
	if err != nil || forced.MCPToken == "" || forced.MCPToken == first.MCPToken || !forced.Configured || forced.TargetID != id {
		t.Fatalf("force initialization must rotate the token: %v %+v", err, forced)
	}
	after, _ := config.Load()
	if after.HTTP.MCP.Port != before.HTTP.MCP.Port || after.HTTP.MCP.Auth.TokenHash == before.HTTP.MCP.Auth.TokenHash {
		t.Fatal("force initialization must preserve settings and rotate only the credential")
	}

	reset := application.UninitializeContext
	for name, call := range map[string]func() error{
		"wrong confirmation": func() error { _, err := ResetLocalConfig(t.Context(), reset, id, true, "delete"); return err },
		"unconfirmed": func() error {
			_, err := ResetLocalConfig(t.Context(), reset, id, false, ConfigDeleteConfirmation)
			return err
		},
		"other target": func() error {
			_, err := ResetLocalConfig(t.Context(), reset, "target_0000000000000000", true, ConfigDeleteConfirmation)
			return err
		},
	} {
		if call() == nil {
			t.Fatalf("reset accepted %s", name)
		}
	}
	if source, _ := config.Source(); !source.Exists {
		t.Fatal("rejected reset removed configuration")
	}
	done, err := ResetLocalConfig(t.Context(), reset, id, true, ConfigDeleteConfirmation)
	if err != nil || done.Configured || done.State != TargetMissing || done.TargetID != id {
		t.Fatalf("reset must verify removal: %v %+v", err, done)
	}
}

func TestDesktopConfigMigrationsReturnOnlyCountsAndRequireConfirmation(t *testing.T) {
	protectedTestRoot(t)
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.ConfigMigrate, capability.ConfigMigrateSecrets} {
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), protectedPayload(t, map[string]any{}, false)); err == nil {
			t.Fatalf("%s ran without confirmation", id)
		}
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), protectedPayload(t, map[string]any{"path": "/etc"}, true)); err == nil {
			t.Fatalf("%s accepted caller supplied input", id)
		}
	}
	migrated, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ConfigMigrate), protectedPayload(t, map[string]any{}, true))
	if err != nil || len(migrated.(map[string]bool)) != 1 || !migrated.(map[string]bool)["migrated"] {
		t.Fatalf("config.migrate result: %#v %v", migrated, err)
	}
	files, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ConfigMigrateSecrets), protectedPayload(t, map[string]any{}, true))
	if err != nil || len(files.(map[string]int)) != 1 {
		t.Fatalf("config.migrate.secrets result: %#v %v", files, err)
	}
}
