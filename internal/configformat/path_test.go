package configformat

import (
	"errors"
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

func TestSetRootPathResolvesSymlinkBeforeMissingDirectorySuffix(t *testing.T) {
	defer SetRootPath("")
	t.Setenv(EnvConfigDir, t.TempDir())
	base := t.TempDir()
	physical := filepath.Join(base, "physical")
	if err := os.Mkdir(physical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	selected := filepath.Join(alias, "missing", "nested", "config")
	resolved, err := resolvePhysicalRoot(selected)
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(physical, "missing", "nested", "config"); resolved != want {
		t.Fatalf("physical root = %q, want %q", resolved, want)
	}
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if got := RootPath(); got != selected {
		t.Fatalf("selected root identity = %q, want %q", got, selected)
	}
	if _, err := os.Lstat(filepath.Join(physical, "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("selection materialized missing ancestor: %v", err)
	}
}

func TestSetRootPathRejectsDanglingSymlinkAncestorsWithoutChangingSelection(t *testing.T) {
	defer SetRootPath("")
	t.Setenv(EnvConfigDir, t.TempDir())
	base := t.TempDir()
	selected := filepath.Join(base, "selected")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", filepath.Join("missing", "nested", "config")} {
		t.Run("suffix="+suffix, func(t *testing.T) {
			alias := filepath.Join(t.TempDir(), "dangling")
			if err := os.Symlink(filepath.Join(base, "absent"), alias); err != nil {
				t.Skipf("symlink unavailable: %v", err)
			}
			if err := SetRootPath(filepath.Join(alias, suffix)); err == nil {
				t.Fatal("accepted dangling symlink in selected root ancestry")
			}
			if got := RootPath(); got != selected {
				t.Fatalf("failed selection changed pinned root to %q", got)
			}
		})
	}
}

func TestMarkRootRejectsRootReplacedWithSymlinkAfterSelection(t *testing.T) {
	defer SetRootPath("")
	t.Setenv(EnvConfigDir, t.TempDir())
	base := t.TempDir()
	selected := filepath.Join(base, "selected")
	outside := filepath.Join(base, "outside")
	if err := os.Mkdir(selected, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(outside, 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(outside, "operator-data")
	if err := os.WriteFile(sentinel, []byte("must-survive"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(selected, filepath.Join(base, "original")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, selected); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	// The selected path stays pinned as a string; MarkRoot must reject a replaced root symlink.
	if got := RootPath(); got != selected {
		t.Fatalf("selected root changed after filesystem replacement: %q", got)
	}
	if err := MarkRoot(RootPath()); err == nil {
		t.Fatal("accepted root replaced with symlink after selection")
	}
	if _, err := os.Lstat(filepath.Join(outside, rootMarker)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("root replacement wrote outside marker or failed unexpectedly: %v", err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "must-survive" {
		t.Fatalf("root replacement modified synthetic outside data: %v", err)
	}
}

func TestMarkRootRejectsReplacedAncestorBeforeCreatingConfig(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	parent := filepath.Join(base, "parent")
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	selected := filepath.Join(parent, "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(parent, filepath.Join(base, "previous-parent")); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(base, "outside")
	if err := os.Mkdir(outside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, parent); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("accepted a replaced selected config-root ancestor")
	}
	if _, err := os.Lstat(filepath.Join(outside, "config")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replaced ancestor caused external config creation: %v", err)
	}
}

func TestMarkRootPreservesSafeSelectedAliasIdentity(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	physical := filepath.Join(base, "physical")
	if err := os.Mkdir(physical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	selected := filepath.Join(alias, "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(selected); err != nil {
		t.Fatalf("valid selected alias initialization rejected: %v", err)
	}
	if got := RootPath(); got != selected {
		t.Fatalf("selected lexical identity changed: %q", got)
	}
	if data, err := os.ReadFile(filepath.Join(physical, "config", rootMarker)); err != nil || strings.TrimSpace(string(data)) != "cm" {
		t.Fatalf("selected alias did not initialize physical root: %q %v", data, err)
	}
}

func TestMarkRootRejectsRealDirectoryReplacementAfterSelection(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	selected := filepath.Join(base, "selected")
	if err := os.Mkdir(selected, 0700); err != nil {
		t.Fatal(err)
	}
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(selected, filepath.Join(base, "original")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(selected, 0700); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("accepted a different directory at the selected physical path")
	}
	for _, root := range []string{selected, filepath.Join(base, "original")} {
		if _, err := os.Lstat(filepath.Join(root, rootMarker)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("marker written to swapped directory %s: %v", root, err)
		}
	}
}

func TestMarkRootRejectsCreatedMissingComponentAfterSelection(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	selected := filepath.Join(base, "new", "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "new"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("accepted a substituted directory that was missing at selection")
	}
	if _, err := os.Lstat(selected); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("created config beneath substituted directory: %v", err)
	}
}

func TestEnsureRootDirectoryPinsMissingRootWithoutMarker(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	t.Setenv(EnvConfigDir, base)
	selected := filepath.Join(base, "new", "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := EnsureRootDirectory(selected); err != nil {
		t.Fatalf("ensure selected root: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(selected, rootMarker)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ensure wrote managed root marker: %v", err)
	}
	if err := MarkRoot(selected); err != nil {
		t.Fatalf("mark pinned root: %v", err)
	}
	if !IsManagedRoot(selected) {
		t.Fatal("pinned root marker not recognized")
	}
}

func TestEnsureRootDirectoryRejectsCreatedMissingComponentAfterSelection(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	t.Setenv(EnvConfigDir, base)
	selected := filepath.Join(base, "new", "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "new"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := EnsureRootDirectory(selected); err == nil {
		t.Fatal("accepted directory created outside the pinned root")
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("mark accepted directory created outside the pinned root")
	}
	if _, err := os.Lstat(selected); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("created config beneath untrusted directory: %v", err)
	}
}

func TestMarkRootRejectsReplacedRealAncestorBeforeCreatingDirectory(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	parent := filepath.Join(base, "parent")
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	selected := filepath.Join(parent, "missing", "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	previous := filepath.Join(base, "original-parent")
	if err := os.Rename(parent, previous); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("accepted a replaced real ancestor")
	}
	for _, candidate := range []string{filepath.Join(previous, "missing"), filepath.Join(parent, "missing")} {
		if _, err := os.Lstat(candidate); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("wrote a directory after the trusted ancestor changed: %s: %v", candidate, err)
		}
	}
}

func TestMarkRootPinsNewRootForRepeatedOperations(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	selected := filepath.Join(base, "new", "nested", "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := MarkRoot(selected); err != nil {
			t.Fatalf("mark selected root: %v", err)
		}
		if !IsManagedRoot(selected) {
			t.Fatal("valid marker was lost across calls")
		}
	}
	if err := RemoveRootMarker(selected); err != nil {
		t.Fatalf("remove selected marker through pinned root: %v", err)
	}
	if IsManagedRoot(selected) {
		t.Fatal("removed marker still reported as managed")
	}
	if err := MarkRoot(selected); err != nil {
		t.Fatalf("recreate selected marker through pinned root: %v", err)
	}
	if err := os.Rename(filepath.Join(base, "new"), filepath.Join(base, "previous")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(selected, 0700); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(selected); err == nil {
		t.Fatal("accepted root ancestry replacement after initial marking")
	}
	if IsManagedRoot(selected) {
		t.Fatal("accepted a substituted selected root as managed")
	}
	if err := RemoveRootMarker(selected); err == nil {
		t.Fatal("removed marker through substituted selected root")
	}
	if !IsManagedRoot(filepath.Join(base, "previous", "nested", "config")) {
		t.Fatal("original root marker was modified")
	}
}

func TestMarkRootAcceptsSafeAliasToExistingRoot(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	physical := filepath.Join(base, "physical")
	if err := os.Mkdir(physical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := SetRootPath(alias); err != nil {
		t.Fatal(err)
	}
	if err := MarkRoot(alias); err != nil {
		t.Fatalf("rejected safe selected root alias: %v", err)
	}
	if RootPath() != alias || !IsManagedRoot(alias) {
		t.Fatal("safe alias identity or marker lost")
	}
}

func TestPinnedRootHandleDoesNotWriteThroughReplacedAlias(t *testing.T) {
	defer SetRootPath("")
	base := t.TempDir()
	parent := filepath.Join(base, "parent")
	outside := filepath.Join(base, "outside")
	for _, name := range []string{parent, outside} {
		if err := os.Mkdir(name, 0700); err != nil {
			t.Fatal(err)
		}
	}
	selected := filepath.Join(parent, "config")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	rootOverride.RLock()
	handle, err := openSelectedRootLocked(true)
	rootOverride.RUnlock()
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	if err := os.Rename(parent, filepath.Join(base, "original-parent")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, parent); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := markRootHandle(handle); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(outside, "config")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("substituted alias received config: %v", err)
	}
	if !IsManagedRoot(filepath.Join(base, "original-parent", "config")) {
		t.Fatal("pinned original directory was not marked")
	}
}

func TestSetRootPathRejectsWindowsProtectedPathCaseVariants(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows path semantics")
	}
	defer SetRootPath("")
	t.Setenv(EnvConfigDir, t.TempDir())
	base := t.TempDir()
	home := filepath.Join(base, "home")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	selected := filepath.Join(base, "selected")
	if err := SetRootPath(selected); err != nil {
		t.Fatal(err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range []string{
		strings.ToUpper(home),
		strings.ToUpper(filepath.Dir(cwd)),
		filepath.VolumeName(cwd) + string(filepath.Separator),
	} {
		if err := SetRootPath(candidate); err == nil {
			t.Errorf("accepted Windows protected root %q", candidate)
		}
		if got := RootPath(); got != selected {
			t.Fatalf("rejected Windows path changed selected root to %q", got)
		}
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
