package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAttributionDefaultsAndExplicitDisable(t *testing.T) {
	defaults := Default()
	if !defaults.Attribution.Commit || !defaults.Attribution.PullRequest {
		t.Fatalf("fresh attribution defaults = %#v, want enabled", defaults.Attribution)
	}

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.Attribution.Commit || !loaded.Attribution.PullRequest {
		t.Fatalf("absent attribution config = %#v, want enabled", loaded.Attribution)
	}

	loaded.Attribution.Commit = false
	loaded.Attribution.PullRequest = false
	if err := SaveAt(root, loaded); err != nil {
		t.Fatal(err)
	}
	reloaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Attribution.Commit || reloaded.Attribution.PullRequest {
		t.Fatalf("explicit attribution disable = %#v, want disabled", reloaded.Attribution)
	}
}
