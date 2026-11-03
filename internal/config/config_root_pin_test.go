package config

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestSelectedConfigRootCannotBeSwappedToAnotherDirectory(t *testing.T) {
	parent := t.TempDir()
	selected := filepath.Join(parent, "selected")
	original := filepath.Join(parent, "original")
	attacker := filepath.Join(parent, "replacement")
	for _, path := range []string{selected, attacker} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := configformat.SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := SaveAt(selected, Default()); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(selected, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(selected, original); err != nil {
		t.Skipf("platform does not allow renaming a pinned directory: %v", err)
	}
	if err := os.Symlink(attacker, selected); err != nil {
		t.Skipf("platform cannot create the redirected config root: %v", err)
	}
	for _, operation := range []func() error{
		func() error { _, err := SourceAt(selected); return err },
		func() error { _, err := LoadAt(selected); return err },
		func() error { return SaveAt(selected, Default()) },
	} {
		if err := operation(); err == nil || !strings.Contains(err.Error(), "root") {
			t.Fatalf("selected root was silently redirected: %v", err)
		}
	}
	if after, err := os.ReadFile(filepath.Join(original, "config.json")); err != nil || !bytes.Equal(after, before) {
		t.Fatalf("pinned config was modified: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(attacker, "config.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replacement root acquired a config: %v", err)
	}
}

func TestConfigSourceRejectsRedirectedJSONFile(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(t.TempDir(), "foreign-config.json")
	if err := os.WriteFile(target, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(root, "config.json")); err != nil {
		t.Skipf("symlinks not permitted: %v", err)
	}
	if _, err := SourceAt(root); err == nil || !strings.Contains(err.Error(), "regular file") {
		t.Fatalf("config source accepted a redirected file: %v", err)
	}
	if err := SaveAt(root, Default()); err == nil {
		t.Fatal("config writer accepted a redirected preexisting JSON file")
	}
}
