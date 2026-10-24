package configformat

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultRootPathUsesHomeCM(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("home unavailable: %v", err)
	}
	if got, want := DefaultRootPath(), filepath.Join(home, ".cm"); got != want {
		t.Fatalf("default root = %q, want %q", got, want)
	}
}

func TestLegacyConfigDirEnvIsIgnored(t *testing.T) {
	defer SetRootPath("")
	t.Setenv("CHATGPT_MCP_CONFIG_DIR", filepath.Join(t.TempDir(), "legacy"))
	t.Setenv(EnvConfigDir, "")
	if err := SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	if got := RootPath(); got != DefaultRootPath() {
		t.Fatalf("legacy config env changed root: got %q want %q", got, DefaultRootPath())
	}
}

func TestRootPathPrecedence(t *testing.T) {
	defer SetRootPath("")
	envRoot := filepath.Join(t.TempDir(), "env")
	flagRoot := filepath.Join(t.TempDir(), "flag")
	t.Setenv(EnvConfigDir, envRoot)
	if err := SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	if got, _ := filepath.Abs(RootPath()); got != filepath.Clean(envRoot) {
		t.Fatalf("env root = %q, want %q", got, envRoot)
	}
	if err := SetRootPath(flagRoot); err != nil {
		t.Fatal(err)
	}
	if got := RootPath(); got != filepath.Clean(flagRoot) {
		t.Fatalf("override root = %q, want %q", got, flagRoot)
	}
}

func TestManagedRootMarker(t *testing.T) {
	root := filepath.Join(t.TempDir(), "isolated")
	if IsManagedRoot(root) {
		t.Fatal("uninitialized root reported as managed")
	}
	if err := MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	if !IsManagedRoot(root) {
		t.Fatal("marked root was not recognized")
	}
	info, err := os.Stat(filepath.Join(root, rootMarker))
	if err != nil {
		t.Fatal(err)
	}
	if info.IsDir() {
		t.Fatal("root marker is a directory")
	}
}

func TestMarkRootRefusesUnsafeMarkerAndRoot(t *testing.T) {
	for _, name := range []string{"invalid marker", "symlink marker", "directory marker", "symlink root"} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "managed")
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			marker := filepath.Join(root, rootMarker)
			outside := filepath.Join(base, "outside")
			if err := os.WriteFile(outside, []byte("must-survive"), 0600); err != nil {
				t.Fatal(err)
			}
			var err error
			switch name {
			case "invalid marker":
				err = os.WriteFile(marker, []byte("not-managed"), 0600)
			case "symlink marker":
				err = os.Symlink(outside, marker)
			case "directory marker":
				err = os.Mkdir(marker, 0700)
			case "symlink root":
				if err = os.Remove(root); err == nil {
					err = os.Symlink(base, root)
				}
			}
			if err != nil {
				if name == "symlink marker" || name == "symlink root" {
					t.Skipf("symlink unavailable: %v", err)
				}
				t.Fatal(err)
			}
			if err := MarkRoot(root); err == nil {
				t.Fatalf("accepted unsafe root state: %s", name)
			}
			if data, err := os.ReadFile(outside); err != nil || string(data) != "must-survive" {
				t.Fatalf("outside file overwritten: %v", err)
			}
			if name == "invalid marker" {
				if data, err := os.ReadFile(marker); err != nil || string(data) != "not-managed" {
					t.Fatalf("invalid marker overwritten: %v", err)
				}
			}
		})
	}
}

func TestMarkRootKeepsValidMarkerUnchanged(t *testing.T) {
	root := t.TempDir()
	marker := filepath.Join(root, rootMarker)
	if err := os.WriteFile(marker, []byte("cm\n"), 0400); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(marker)
	if err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(marker)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != before.Mode().Perm() {
		t.Fatalf("valid marker was rewritten: mode %v", info.Mode().Perm())
	}
}

func TestSetRootPathRejectsCurrentWorkingDirectoryAndHome(t *testing.T) {
	defer SetRootPath("")
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := SetRootPath(cwd); err == nil {
		t.Fatal("current working directory was accepted as config root")
	}
	home, err := os.UserHomeDir()
	if err == nil {
		if err := SetRootPath(home); err == nil {
			t.Fatal("user home directory was accepted as config root")
		}
	}
}
