//go:build linux

package shell

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestDiscoverSandboxExecutablePaths(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	config := filepath.Join(root, ".config", "bin")
	outside := filepath.Join(root, "other")
	for _, dir := range []string{bin, config, outside} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(path, []byte("fixture"), mode); err != nil {
			t.Fatal(err)
		}
	}
	tool := filepath.Join(bin, "a-tool")
	linkedTarget := filepath.Join(outside, "linked-tool")
	write(tool, 0700)
	write(linkedTarget, 0755)
	write(filepath.Join(bin, "not-executable"), 0600)
	write(filepath.Join(config, "private-tool"), 0700)
	if err := os.Symlink(linkedTarget, filepath.Join(bin, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "missing"), filepath.Join(bin, "broken")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(config, "private-tool"), filepath.Join(bin, "private-link")); err != nil {
		t.Fatal(err)
	}
	dirs, files, err := discoverSandboxExecutablePaths([]string{
		"OTHER=/ignored",
		"PATH=" + config + ":" + bin + ":" + bin + ":relative-bin",
	}, root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(dirs, []string{bin}) {
		t.Fatalf("directories = %q, want %q", dirs, []string{bin})
	}
	if !reflect.DeepEqual(files, []string{tool, filepath.Join(bin, "linked"), linkedTarget}) {
		t.Fatalf("executables = %q, want aliases and targets", files)
	}
}

func TestDiscoverSandboxExecutablePathsDirectoryLinksAndMissing(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(bin, "executable")
	if err := os.WriteFile(executable, []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(bin, alias); err != nil {
		t.Fatal(err)
	}
	dirs, files, err := discoverSandboxExecutablePaths([]string{alias, "relative", filepath.Join(root, "missing")}, root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(dirs, []string{bin}) || !reflect.DeepEqual(files, []string{executable}) {
		t.Fatalf("unexpected discovery: dirs=%q files=%q", dirs, files)
	}
	dirs, files, err = discoverSandboxExecutablePaths(nil, root)
	if err != nil || len(dirs) != 0 || len(files) != 0 {
		t.Fatalf("empty PATH: dirs=%q files=%q err=%v", dirs, files, err)
	}
}

func TestDiscoverSandboxExecutablePathsPreservesHostPathOrder(t *testing.T) {
	root := t.TempDir()
	first, second := filepath.Join(root, "z-first"), filepath.Join(root, "a-second")
	for _, dir := range []string{first, second} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "tool"), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	dirs, files, err := discoverSandboxExecutablePaths([]string{"PATH=" + first + ":" + second}, root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(dirs, []string{first, second}) ||
		!reflect.DeepEqual(files, []string{filepath.Join(first, "tool"), filepath.Join(second, "tool")}) {
		t.Fatalf("effective host PATH order lost: dirs=%q files=%q", dirs, files)
	}
}
