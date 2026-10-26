package cli

import (
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/controlplane"
)

func TestRuntimeCommandsKeepShortCommandSemantics(t *testing.T) {
	root := newRootCommand()
	for _, name := range []string{"up", "down", "restart", "status", "logs", "doctor"} {
		short := findCanonicalCommand(root, name)
		nested := findCanonicalCommand(root, "runtime "+name)
		if short == nil || nested == nil {
			t.Fatalf("missing paired runtime commands for %s", name)
		}
		if short.RunE != nil && reflect.ValueOf(short.RunE).Pointer() != reflect.ValueOf(nested.RunE).Pointer() {
			t.Errorf("%s handlers differ", name)
		}
		if short.Args != nil && reflect.ValueOf(short.Args).Pointer() != reflect.ValueOf(nested.Args).Pointer() {
			t.Errorf("%s argument validation differs", name)
		}
		if a, ok := canonicalCommandOperation(short); !ok {
			t.Errorf("%s missing canonical operation", name)
		} else if b, nestedOK := canonicalCommandOperation(nested); !nestedOK || a != b {
			t.Errorf("%s capability mismatch: %q vs %q", name, a, b)
		}
		if controlplane.PathFromArgs([]string{"runtime", name}) != controlplane.PathFromArgs([]string{name}) {
			t.Errorf("%s control-plane path differs", name)
		}
		assertSameLocalFlags(t, short, nested)
	}
	for _, name := range []string{"up", "down", "restart"} {
		short := findCanonicalCommand(root, name)
		nested := findCanonicalCommand(root, "runtime "+name)
		if short.Flags().Lookup("system") == nil || nested.Flags().Lookup("system") == nil {
			t.Errorf("%s missing --system", name)
		}
	}
	if findCanonicalCommand(root, "down").RunE == nil || reflect.ValueOf(findCanonicalCommand(root, "down").RunE).Pointer() != reflect.ValueOf(runDown).Pointer() {
		t.Fatal("down no longer uses service removal handler")
	}
}

func assertSameLocalFlags(t *testing.T, a, b *cobra.Command) {
	t.Helper()
	flags := func(command *cobra.Command) []string {
		var entries []string
		command.LocalNonPersistentFlags().VisitAll(func(flag *pflag.Flag) {
			entries = append(entries, flag.Name+"="+flag.DefValue+":"+flag.Value.Type())
		})
		sort.Strings(entries)
		return entries
	}
	if !reflect.DeepEqual(flags(a), flags(b)) {
		t.Errorf("%s flags differ: %v vs %v", a.Name(), flags(a), flags(b))
	}
}

func TestTransportCommandsCarryExistingCapabilities(t *testing.T) {
	root := newRootCommand()
	tests := map[string]capability.ID{
		"transport list":                           capability.StatusOverview,
		"transport endpoints":                      capability.StatusOverview,
		"transport http status":                    capability.StatusOverview,
		"transport http enable":                    capability.ConfigSet,
		"transport http disable":                   capability.ConfigSet,
		"transport http port":                      capability.ConfigSet,
		"transport http serve":                     capability.MCPHTTP,
		"transport http auth rotate":               capability.AuthMCPRotate,
		"transport http auth enable":               capability.AuthMCPEnable,
		"transport http auth disable":              capability.AuthMCPDisable,
		"transport http auth status":               capability.AuthStatus,
		"transport http auth legacy bearer enable": capability.ConfigSet,
		"transport cloudflare status":              capability.StatusOverview,
		"transport cloudflare quick enable":        capability.ConfigSet,
		"transport cloudflare quick disable":       capability.ConfigSet,
		"transport cloudflare managed token env":   capability.ConfigSet,
		"transport cloudflare auth rotate":         capability.ConfigSet,
		"transport cloudflare auth enable":         capability.ConfigSet,
		"transport cloudflare auth status":         capability.AuthStatus,
		"transport openai status":                  capability.TunnelStatus,
		"transport openai key set":                 capability.TunnelConfigure,
		"transport openai admin key verify":        capability.TunnelAdminKeyVerify,
		"transport openai delete":                  capability.TunnelDelete,
	}
	for path, expected := range tests {
		command := findCanonicalCommand(root, path)
		if command == nil || !command.Runnable() {
			t.Errorf("%s is not runnable", path)
			continue
		}
		got, ok := canonicalCommandOperation(command)
		if !ok || got != expected {
			t.Errorf("%s capability = %q, want %q", path, got, expected)
		}
		if resolved, found := capability.ForPath(path); !found || resolved != expected {
			t.Errorf("%s cannot resolve capability: %q", path, resolved)
		}
		if canonical, found := capability.Lookup(expected); found {
			if controlplane.IsReadOnlyArgs(strings.Fields(path)) != canonical.Effects.ReadOnly {
				t.Errorf("%s read-only guard differs", path)
			}
			if controlplane.ApprovalEligibleArgs(strings.Fields(path)) != canonical.Confirmation.ControlApproval {
				t.Errorf("%s approval guard differs", path)
			}
		}
	}
}

func TestFindCommandsUsesOnlyPublicCobraPaths(t *testing.T) {
	root := newRootCommand()
	if command := findCanonicalCommand(root, "find"); command == nil || !command.Runnable() {
		t.Fatal("find command is unavailable")
	} else if _, mapped := canonicalCommandOperation(command); mapped {
		t.Fatal("read-only command discovery should remain a presentation, not impersonate an unrelated capability")
	}
	matches := findCLICommands(root, "cloudflare auth")
	if len(matches) == 0 {
		t.Fatal("expected Cloudflare auth command matches")
	}
	for _, match := range matches {
		if strings.Contains(match.Path, "_service") || strings.Contains(match.Path, "_desktop") {
			t.Fatalf("hidden command leaked: %q", match.Path)
		}
		if findCanonicalCommand(root, match.Path) == nil {
			t.Fatalf("found command is missing from Cobra: %q", match.Path)
		}
	}
	for _, term := range []string{"runtime restart", "transport openai", "transport http serve"} {
		result := findCLICommands(root, term)
		if len(result) == 0 || result[0].Path != term {
			t.Errorf("exact query %q did not rank first: %+v", term, result)
		}
	}
}

func TestRootHelpGroupsCommands(t *testing.T) {
	root := newRootCommand()
	for _, path := range []string{"up", "down", "restart", "status", "logs", "doctor", "tui", "transport", "runtime", "find"} {
		cmd := findCanonicalCommand(root, path)
		if cmd == nil || cmd.GroupID == "" {
			t.Errorf("%s missing help group", path)
		}
	}
}

func TestUnknownRuntimeAndTransportPathsFailClosed(t *testing.T) {
	for _, path := range []string{
		"runtime request approve", "runtime tunnel delete", "runtime config set",
		"transport cloudflare quick delete", "transport cloudflare managed revoke",
		"transport http insecure allow", "transport openai request approve",
	} {
		if id, ok := capability.ForPath(path); ok {
			t.Errorf("nonexistent CLI path %q inherited capability %q", path, id)
		}
		if controlplane.IsReadOnlyArgs(strings.Fields(path)) || controlplane.ApprovalEligibleArgs(strings.Fields(path)) {
			t.Errorf("nonexistent CLI path %q inherited read/approval privileges", path)
		}
	}
}
