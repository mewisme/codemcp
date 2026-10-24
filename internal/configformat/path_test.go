package configformat

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestDefaultRootPathUsesHomeCM(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(EnvConfigDir, "")
	defer SetRootPath("")
	resolvedHome, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("home unavailable: %v", err)
	}
	if resolvedHome != home {
		t.Fatalf("home = %q, want disposable %q", resolvedHome, home)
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
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := SetRootPath(cwd); err == nil {
		t.Fatal("current working directory was accepted as config root")
	}
	if err := SetRootPath(home); err == nil {
		t.Fatal("user home directory was accepted as config root")
	}
	if runtime.GOOS == "windows" {
		if err := SetRootPath(strings.ToUpper(home)); err == nil {
			t.Fatal("case-varied user home directory was accepted as config root")
		}
	}
	if err := SetRootPath(filepath.Dir(cwd)); err == nil {
		t.Fatal("current working directory ancestor was accepted as config root")
	}
	if err := SetRootPath(filepath.VolumeName(cwd) + string(filepath.Separator)); err == nil {
		t.Fatal("filesystem root was accepted as config root")
	}
}

func TestSetRootPathRejectsPhysicalAliasesWithoutChangingPinnedRoot(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	home := filepath.Join(base, "home")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	pinned := filepath.Join(base, "selected")
	if err := SetRootPath(pinned); err != nil {
		t.Fatal(err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct{ name, target string }{
		{name: "home", target: home},
		{name: "cwd", target: filepath.Dir(cwd)},
	} {
		t.Run(item.name, func(t *testing.T) {
			alias := filepath.Join(base, item.name+"-alias")
			if err := os.Symlink(item.target, alias); err != nil {
				t.Skipf("directory symlink unavailable: %v", err)
			}
			if err := SetRootPath(alias); err == nil {
				t.Fatalf("accepted alias to protected directory: %s", alias)
			}
			if got := RootPath(); got != pinned {
				t.Fatalf("rejected alias changed selected root to %q", got)
			}
		})
	}
}

func TestSetRootPathRejectsDanglingAlias(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	root := filepath.Join(base, "good-root")
	if err := SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "broken")
	if err := os.Symlink(filepath.Join(base, "missing"), alias); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := SetRootPath(filepath.Join(alias, "config")); err == nil {
		t.Fatal("accepted dangling config directory ancestor")
	}
	if got := RootPath(); got != root {
		t.Fatalf("rejected alias changed root to %q", got)
	}
}

func TestSetRootPathPreservesSafeAliasIdentity(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	actual := filepath.Join(base, "actual")
	if err := os.Mkdir(actual, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(actual, alias); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := SetRootPath(alias); err != nil {
		t.Fatal(err)
	}
	if got := RootPath(); got != alias {
		t.Fatalf("service-compatible root identity changed from %q to %q", alias, got)
	}
}

func TestDefaultRootPathDoesNotFallBackToRelativeDirectory(t *testing.T) {
	defer SetRootPath("")
	t.Setenv(EnvConfigDir, "")
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	t.Setenv("HOMEDRIVE", "")
	t.Setenv("HOMEPATH", "")
	if _, err := os.UserHomeDir(); err == nil {
		t.Skip("platform supplies a home despite cleared home environment")
	}
	if root := DefaultRootPath(); root != "" {
		t.Fatalf("default root without home = %q, want empty", root)
	}
	if root := RootPath(); root != "" {
		t.Fatalf("root without home = %q, want empty", root)
	}
}

func TestSamePathUsesPlatformCaseRules(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mixed-case")
	upper := strings.ToUpper(path)
	if !samePath(path, path) {
		t.Fatal("identical paths were not equal")
	}
	if got, want := samePath(path, upper), runtime.GOOS == "windows"; got != want {
		t.Fatalf("path comparison is case-insensitive = %t, want %t", got, want)
	}
}
