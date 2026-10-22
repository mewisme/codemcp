//go:build linux

package shell

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestPrioritizeSandboxCommandExecutablesAfterLargePATH(t *testing.T) {
	paths := make([]string, 500)
	for i := range paths {
		paths[i] = filepath.Join("/home/fixture/toolchains/bin", fmt.Sprintf("other-%03d", i))
	}
	late := "/home/fixture/toolchains/bin/arbitrary-tool-xyz"
	paths = append(paths, late)
	got := prioritizeSandboxCommandExecutables(paths, []string{"/bin/sh", "-c", "arbitrary-tool-xyz --version"})
	if len(got) != len(paths) || got[0] != late || got[1] != paths[0] {
		t.Fatalf("explicitly used PATH tool was not prioritized: first=%q want=%q", got[0], late)
	}
}

func TestPrioritizeSandboxCommandExecutablesDoesNotInventHostPaths(t *testing.T) {
	paths := []string{"/safe/bin/first", "/safe/bin/second"}
	got := prioritizeSandboxCommandExecutables(paths, []string{"/bin/sh", "-c", "$(malicious-unknown-command) second"})
	if len(got) != 2 || got[0] != paths[1] || got[1] != paths[0] {
		t.Fatalf("priority changed the set of available executable paths: %q", got)
	}
}

func TestPrioritizeSandboxCommandExecutablesKeepsPATHOrderWhenNoMatch(t *testing.T) {
	paths := []string{"/safe/bin/a", "/safe/bin/b"}
	got := prioritizeSandboxCommandExecutables(paths, []string{"/bin/sh", "-c", "echo hello"})
	if len(got) != len(paths) || got[0] != paths[0] || got[1] != paths[1] {
		t.Fatalf("PATH order unexpectedly changed: %q", got)
	}
}
