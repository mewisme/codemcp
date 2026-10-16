package capability

import (
	"slices"
	"testing"
)

// Desktop status UI must use these existing capability IDs, not derive an
// action name from Target.actions or create a second service command catalog.
func TestRuntimeStatusDesktopHandoffCapabilityIDs(t *testing.T) {
	for _, item := range []struct {
		id   ID
		wire string
	}{
		{RuntimeStatusSync, "runtime.status.sync"},
		{RuntimeServiceList, "runtime.service.list"},
		{RuntimeServiceRestart, "runtime.service.restart"},
		{IntegrationCodeGraphWorkspaceSync, "integration.codegraph.workspace.sync"},
		{ShellReset, "shell.reset"},
	} {
		if string(item.id) != item.wire {
			t.Fatalf("operator capability ID changed: %s => %s", item.wire, item.id)
		}
		if _, ok := Lookup(item.id); !ok {
			t.Fatalf("Desktop handoff refers to unregistered capability %s", item.id)
		}
	}
	read, _ := Lookup(RuntimeStatusSync)
	if read.Kind != KindQuery || read.Authorization != AuthorizationOperator || read.CLI.CanonicalPath != "service status" || !read.Effects.ReadOnly {
		t.Fatalf("status read acquired mutation semantics: %+v", read)
	}
	restart, _ := Lookup(RuntimeServiceRestart)
	if restart.Kind != KindRuntime || restart.Authorization != AuthorizationOperator || restart.CLI.CanonicalPath != "service restart" ||
		!slices.Contains(restart.CLI.Aliases, "service reconnect") || restart.Effects.ReadOnly {
		t.Fatalf("manual service reconnect lost existing restart ownership: %+v", restart)
	}
}
