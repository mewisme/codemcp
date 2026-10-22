//go:build linux

package shell

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAppendSandboxExecutableMountsFilesAndAliases(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(bin, "tool")
	alias := filepath.Join(bin, "alias")
	if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("tool", alias); err != nil {
		t.Fatal(err)
	}
	args, err := appendSandboxExecutableMounts(nil, []string{alias, file}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"--dir", bin}, {"--ro-bind", file, file}, {"--symlink", file, alias}}
	for _, segment := range want {
		found := false
		for i := 0; i+len(segment) <= len(args); i++ {
			if slices.Equal(args[i:i+len(segment)], segment) {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("mount plan missing %q in %q", segment, args)
		}
	}
	for i := 0; i+2 < len(args); i++ {
		if args[i] == "--ro-bind" && args[i+1] == root {
			t.Fatalf("mount plan bound whole host directory: %q", args)
		}
	}
}

func TestAppendSandboxExecutableMountsRejectsProtectedPath(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	secretDir := filepath.Join(root, ".ssh")
	if err := os.MkdirAll(secretDir, 0700); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(secretDir, "private")
	if err := os.WriteFile(secret, []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxExecutableMounts(nil, []string{secret}, workspace); err == nil {
		t.Fatal("protected executable was mapped into sandbox")
	}
}

func TestAppendSandboxExecutableMountsLargeHostPathCannotBlockAllCommands(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(bin, "one-executable")
	if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 5000)
	for i := range paths {
		paths[i] = file
	}
	args, err := appendSandboxExecutableMounts(nil, paths, workspace)
	if err != nil {
		t.Fatalf("oversized duplicate PATH blocked managed shell: %v", err)
	}
	for i := 0; i+2 < len(args); i++ {
		if args[i] == "--ro-bind" && args[i+1] == file && args[i+2] == file {
			return
		}
	}
	t.Fatal("valid executable omitted from bounded mapping")
}

func TestAppendSandboxExecutableMountsStaysWithinBubblewrapArgumentBudget(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 1500)
	for i := range paths {
		file := filepath.Join(bin, fmt.Sprintf("test-%04d", i))
		if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			t.Fatal(err)
		}
		paths[i] = file
	}
	args, err := appendSandboxExecutableMounts(nil, paths, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) > 2048 {
		t.Fatalf("mount argv too large for Bubblewrap: %d", len(args))
	}
	if !slices.Contains(args, paths[0]) {
		t.Fatal("first executable omitted from bounded PATH")
	}
}
