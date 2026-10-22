//go:build linux

package shell

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrioritizedCustomExecutableRunsWithBubblewrapMounts(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	files := make([]string, 0, 282)
	for i := 0; i < 280; i++ {
		path := filepath.Join(bin, fmt.Sprintf("unneeded-%03d", i))
		if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			t.Fatal(err)
		}
		files = append(files, path)
	}
	late := filepath.Join(bin, "late-custom-fixture")
	if err := os.WriteFile(late, []byte("#!/bin/sh\nprintf 'custom-ready\\n'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	files = append(files, late)
	prioritized := prioritizeSandboxCommandExecutables(files, []string{"/bin/sh", "-c", "late-custom-fixture"})
	if prioritized[0] != late {
		t.Fatal("requested command did not precede mount budget")
	}
	args := []string{
		"--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/",
		"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
	}
	args, err = appendSandboxExecutableMountsRequired(args, prioritized, workspace, "/bin/sh")
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", late, late) {
		t.Fatal("requested PATH executable absent from bounded mount plan")
	}
	args = append(args, "--", "/bin/sh", "-c", late)
	command := exec.Command(bwrap, args...)
	output, err := command.CombinedOutput()
	if err != nil {
		if strings.Contains(string(output), "Operation not permitted") || strings.Contains(string(output), "Creating new namespace failed") {
			t.Skipf("Nested Bubblewrap namespaces unavailable in test runner: %s", output)
		}
		t.Fatalf("custom executable failed in Bubblewrap: %v: %s", err, output)
	}
	if strings.TrimSpace(string(output)) != "custom-ready" {
		t.Fatalf("unexpected custom executable output: %q", output)
	}
}
