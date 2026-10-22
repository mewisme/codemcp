//go:build linux

package shell

import (
	"context"
	"os/exec"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestManagedShellBubblewrapNeverPutsEnvironmentValuesInArgv(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	identity := AgentIdentity{ID: "agent_abcd1234abcd1234", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	command := exec.CommandContext(ctx, "/bin/sh", "-c", "printf fixture")
	command.Dir = workspace
	const syntheticSecret = "cm-synthetic-secret-argv-sentinel-018271"
	command.Env = []string{"PATH=/usr/bin:/bin", "CM_FIXTURE_TOKEN=" + syntheticSecret}
	wrapped, cleanup, err := PrepareRestrictedAgentCommand(ctx, AgentProcessRequest{
		WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
	}, command)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	for _, argument := range wrapped.Args {
		if strings.Contains(argument, syntheticSecret) || argument == "--setenv" {
			t.Fatal("Bubblewrap argv contains environment data")
		}
	}
}

func TestManagedBubblewrapPreservesCommandArgvZeroAndAllowsEmptyArgs(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	identity := AgentIdentity{ID: "agent_abcd1234abcd5678", Generation: 1}
	for _, test := range []struct {
		name      string
		argv      []string
		wantArgv0 string
	}{
		{name: "no argv", argv: nil},
		{name: "custom argv0", argv: []string{"custom-shell", "-c", "exit 0"}, wantArgv0: "custom-shell"},
	} {
		t.Run(test.name, func(t *testing.T) {
			cmd := &exec.Cmd{Path: "/bin/sh", Args: test.argv, Dir: workspace, Env: []string{"PATH=/usr/bin:/bin"}}
			wrapped, cleanup, err := PrepareRestrictedAgentCommand(WithAgentIdentity(context.Background(), identity), AgentProcessRequest{
				WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
			}, cmd)
			if err != nil {
				t.Fatal(err)
			}
			defer cleanup()
			for i := 0; i+1 < len(wrapped.Args); i++ {
				if wrapped.Args[i] == "--argv0" {
					if wrapped.Args[i+1] != test.wantArgv0 {
						t.Fatalf("argv0 changed: %q", wrapped.Args[i+1])
					}
					return
				}
			}
			if test.wantArgv0 != "" {
				t.Fatalf("custom argv0 lost: %q", wrapped.Args)
			}
		})
	}
}
