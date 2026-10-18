package application

import (
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
)

func TestDesktopGenericSettingsRejectCredentialRevealRotationAndMutation(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	dispatcher := NewDispatcher()
	if err := BindSettingOperations(dispatcher, NewSettingService()); err != nil {
		t.Fatal(err)
	}
	ctx := WithOperationInterface(t.Context(), OperationInterfaceDesktop)
	for _, input := range []ConfigGetInput{
		{Key: "http.mcp.auth.token", Reveal: true},
		{Key: "integrations.codegraph.enabled", Reveal: true},
	} {
		if result, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ConfigGet, Input: input}); ErrorCodeOf(err) != ErrorUnsupported {
			t.Fatalf("generic Desktop must not reveal raw configuration: input=%+v result=%+v err=%v", input, result, err)
		}
	}
	for _, input := range []ConfigSetInput{
		{Action: "rotate", Key: "http.mcp.auth.token"},
		{Action: "set", Key: "http.mcp.auth.token", Value: "unsafe-secret"},
		{Action: "apply", Changes: []SettingChange{{Key: "integrations.codegraph.enabled", Value: "false"}}},
		{Action: "set", Key: "integrations.codegraph.enabled", Value: "false"},
		{Action: "set", Key: "integrations.codegraph.enabled", Value: "false", ExpectedValue: "true", CheckExpected: false},
		{Action: "set", Key: "integrations.codegraph.enabled", Value: "wrong", ExpectedValue: "true", CheckExpected: true},
	} {
		if result, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ConfigSet, Input: input}); ErrorCodeOf(err) != ErrorUnsupported {
			t.Fatalf("generic Desktop must not run unsafe configuration action: input=%+v result=%+v err=%v", input, result, err)
		}
	}
	status, err := dispatcher.Dispatch(ctx, DispatchRequest{
		Operation: capability.ConfigGet,
		Input:     ConfigGetInput{Key: "integrations.codegraph.enabled"},
	})
	if err != nil || status.Value.(SettingResult).Value != "true" {
		t.Fatalf("unsafe Desktop setting actions modified canonical config: result=%+v err=%v", status, err)
	}
}

func TestDesktopCodeGraphSettingRetainsBoundExpectedValue(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if _, err := Initialize(InitOptions{}); err != nil {
		t.Fatal(err)
	}
	dispatcher := NewDispatcher()
	if err := BindSettingOperations(dispatcher, NewSettingService()); err != nil {
		t.Fatal(err)
	}
	ctx := WithOperationInterface(t.Context(), OperationInterfaceDesktop)
	input := ConfigSetInput{Action: "set", Key: "integrations.codegraph.enabled", Value: "false", CheckExpected: true, ExpectedValue: "true"}
	if _, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ConfigSet, Input: input}); err != nil {
		t.Fatalf("Go refused a scoped CodeGraph configuration mutation: %v", err)
	}
	if _, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ConfigSet, Input: input}); ErrorCodeOf(err) != ErrorConflict {
		t.Fatalf("Go accepted stale Desktop CodeGraph setting precondition: %v", err)
	}
	status, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ConfigGet, Input: ConfigGetInput{Key: "integrations.codegraph.enabled"}})
	if err != nil || status.Value.(SettingResult).Value != "false" {
		t.Fatalf("Go owner did not persist the CodeGraph boolean: result=%+v err=%v", status, err)
	}
}
