package attribution

import (
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestLoadConfigDefaultsAndPartialOverride(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)

	cfg, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Commit || !cfg.PullRequest {
		t.Fatalf("missing config = %#v, want both enabled", cfg)
	}

	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"attribution":{"commit":false}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Commit || !cfg.PullRequest {
		t.Fatalf("partial config = %#v, want commit disabled and pull request enabled", cfg)
	}
}
