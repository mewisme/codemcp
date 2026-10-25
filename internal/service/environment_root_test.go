package service

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func testManagedEnvironmentSnapshot() EnvironmentSnapshot {
	return EnvironmentSnapshot{Version: environmentVersion, Values: map[string]string{"PATH": "/managed/bin"}}
}

func TestManagedEnvironmentStableRootAlias(t *testing.T) {
	parent := t.TempDir()
	physical := filepath.Join(parent, "physical")
	if err := os.Mkdir(physical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(parent, "selected")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	t.Setenv("CM_CONFIG_DIR", alias)
	snapshot := testManagedEnvironmentSnapshot()
	hash, err := SaveEnvironment(alias, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if loaded, err := LoadEnvironment(alias, hash); err != nil || loaded.Values["PATH"] != snapshot.Values["PATH"] {
		t.Fatalf("selected alias load = %#v, %v", loaded, err)
	}
	if loaded, err := LoadEnvironment(physical, hash); err != nil || loaded.Values["PATH"] != snapshot.Values["PATH"] {
		t.Fatalf("physical root load = %#v, %v", loaded, err)
	}
	if EnvironmentPath(alias) != filepath.Join(alias, "runtime", "environment.json") {
		t.Fatal("managed environment changed the lexical config root")
	}
}

func TestManagedEnvironmentRejectsSelectedAliasSwapBeforeFirstOpen(t *testing.T) {
	defer configformat.SetRootPath("")
	base := t.TempDir()
	physical := filepath.Join(base, "physical")
	outside := filepath.Join(base, "outside")
	for _, dir := range []string{physical, outside} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(base, "selected")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	t.Setenv("CM_CONFIG_DIR", alias)
	if err := configformat.SetRootPath(alias); err != nil {
		t.Fatal(err)
	}
	snapshot := testManagedEnvironmentSnapshot()
	originalHash, err := SaveEnvironment(alias, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, alias); err != nil {
		t.Fatal(err)
	}
	if _, err := SaveEnvironment(alias, snapshot); err == nil {
		t.Fatal("accepted a config-root alias replaced before initial snapshot opening")
	}
	if _, err := LoadEnvironment(alias, originalHash); err == nil {
		t.Fatal("loaded managed environment through a substituted selected alias")
	}
	if _, err := os.Lstat(filepath.Join(outside, "runtime")); !os.IsNotExist(err) {
		t.Fatalf("created snapshot runtime at substituted root: %v", err)
	}
	if loaded, err := LoadEnvironment(physical, originalHash); err != nil || loaded.Values["PATH"] != snapshot.Values["PATH"] {
		t.Fatalf("changed pinned original snapshot: %#v, %v", loaded, err)
	}
}

func TestManagedEnvironmentRejectsSelectedRealRootReplacementBeforeFirstOpen(t *testing.T) {
	defer configformat.SetRootPath("")
	base := t.TempDir()
	root := filepath.Join(base, "selected")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	snapshot := testManagedEnvironmentSnapshot()
	originalHash, err := SaveEnvironment(root, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	previous := filepath.Join(base, "original")
	if err := os.Rename(root, previous); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := SaveEnvironment(root, snapshot); err == nil {
		t.Fatal("accepted a replaced physical config root before initial snapshot opening")
	}
	if _, err := LoadEnvironment(root, originalHash); err == nil {
		t.Fatal("loaded managed environment through a replaced physical root")
	}
	if _, err := os.Lstat(filepath.Join(root, "runtime")); !os.IsNotExist(err) {
		t.Fatalf("wrote managed runtime to substituted physical root: %v", err)
	}
	if loaded, err := LoadEnvironment(previous, originalHash); err != nil || loaded.Values["PATH"] != snapshot.Values["PATH"] {
		t.Fatalf("original snapshot was changed: %#v, %v", loaded, err)
	}
}

func TestManagedEnvironmentRejectsUnsafePaths(t *testing.T) {
	t.Run("missing-root", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "missing")
		t.Setenv("CM_CONFIG_DIR", path)
		if _, err := SaveEnvironment(path, testManagedEnvironmentSnapshot()); err == nil {
			t.Fatal("missing config root was implicitly initialized")
		}
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("missing root mutated: %v", err)
		}
	})

	t.Run("linked-runtime", func(t *testing.T) {
		root, outside := t.TempDir(), t.TempDir()
		t.Setenv("CM_CONFIG_DIR", root)
		sentinel := filepath.Join(outside, "environment.json")
		if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(root, "runtime")); err != nil {
			t.Skipf("directory symlinks unavailable: %v", err)
		}
		if _, err := SaveEnvironment(root, testManagedEnvironmentSnapshot()); err == nil {
			t.Fatal("linked runtime directory accepted for save")
		}
		if _, err := LoadEnvironment(root, ""); err == nil {
			t.Fatal("linked runtime directory accepted for load")
		}
		data, err := os.ReadFile(sentinel)
		if err != nil || string(data) != "outside-untouched" {
			t.Fatalf("outside snapshot modified: %q, %v", data, err)
		}
	})

	t.Run("linked-snapshot", func(t *testing.T) {
		root, outside := t.TempDir(), t.TempDir()
		t.Setenv("CM_CONFIG_DIR", root)
		if err := os.Mkdir(filepath.Join(root, "runtime"), 0700); err != nil {
			t.Fatal(err)
		}
		sentinel := filepath.Join(outside, "environment.json")
		if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
			t.Fatal(err)
		}
		path := EnvironmentPath(root)
		if err := os.Symlink(sentinel, path); err != nil {
			t.Skipf("file symlinks unavailable: %v", err)
		}
		if _, err := SaveEnvironment(root, testManagedEnvironmentSnapshot()); err == nil {
			t.Fatal("linked snapshot accepted for save")
		}
		if _, err := LoadEnvironment(root, ""); err == nil {
			t.Fatal("linked snapshot accepted for load")
		}
		data, err := os.ReadFile(sentinel)
		if err != nil || string(data) != "outside-untouched" {
			t.Fatalf("outside snapshot modified: %q, %v", data, err)
		}
		if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("unsafe snapshot was replaced: %v, %v", info, err)
		}
	})
}

func TestManagedEnvironmentRejectsAncestorAliasSwapBeforeReplace(t *testing.T) {
	base := t.TempDir()
	physicalParent := filepath.Join(base, "physical-parent")
	outsideParent := filepath.Join(base, "outside-parent")
	for _, parent := range []string{physicalParent, outsideParent} {
		if err := os.MkdirAll(filepath.Join(parent, "config"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.Join(physicalParent, "config")
	t.Setenv("CM_CONFIG_DIR", root)
	original := testManagedEnvironmentSnapshot()
	oldHash, err := SaveEnvironment(root, original)
	if err != nil {
		t.Fatal(err)
	}
	outsideRoot := filepath.Join(outsideParent, "config")
	if err := os.Mkdir(filepath.Join(outsideRoot, "runtime"), 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := EnvironmentPath(outsideRoot)
	if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "selected-parent")
	if err := os.Symlink(physicalParent, link); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	alias := filepath.Join(link, "config")
	t.Setenv("CM_CONFIG_DIR", alias)
	if err := writeManagedEnvironment(alias, []byte("new snapshot\n"), func() {
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideParent, link); err != nil {
			t.Fatal(err)
		}
	}); err == nil {
		t.Fatal("rebound ancestor alias passed identity validation")
	}
	if loaded, err := LoadEnvironment(root, oldHash); err != nil || loaded.Values["PATH"] != original.Values["PATH"] {
		t.Fatalf("original snapshot changed: %#v, %v", loaded, err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "outside-untouched" {
		t.Fatalf("outside sentinel changed: %q, %v", data, err)
	}
}

func TestManagedEnvironmentRejectsRuntimeSwapBeforeReplace(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	original := testManagedEnvironmentSnapshot()
	hash, err := SaveEnvironment(root, original)
	if err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(outside, "environment.json")
	if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	runtimeDir := filepath.Join(root, "runtime")
	moved := filepath.Join(root, "runtime-moved")
	swapped := false
	err = writeManagedEnvironment(root, []byte("new snapshot\n"), func() {
		if renameErr := os.Rename(runtimeDir, moved); renameErr != nil {
			return
		}
		if linkErr := os.Symlink(outside, runtimeDir); linkErr != nil {
			_ = os.Rename(moved, runtimeDir)
			return
		}
		swapped = true
	})
	if !swapped {
		t.Skip("runtime directory swap unavailable on this platform")
	}
	if err == nil {
		t.Fatal("rebound runtime directory passed identity validation")
	}
	if data, err := os.ReadFile(filepath.Join(moved, "environment.json")); err != nil || environmentHash(data) != hash {
		t.Fatalf("original snapshot changed: %q, %v", data, err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "outside-untouched" {
		t.Fatalf("outside sentinel changed: %q, %v", data, err)
	}
}

func TestManagedEnvironmentRootSwapRaceDoesNotWriteOutside(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory symlink churn requires platform-specific privileges")
	}
	base := t.TempDir()
	physical, outside := filepath.Join(base, "physical"), filepath.Join(base, "outside")
	for _, dir := range []string{physical, outside} {
		if err := os.MkdirAll(filepath.Join(dir, "runtime"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("CM_CONFIG_DIR", physical)
	if _, err := SaveEnvironment(physical, testManagedEnvironmentSnapshot()); err != nil {
		t.Fatal(err)
	}
	sentinel := EnvironmentPath(outside)
	if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	originalData, err := os.ReadFile(EnvironmentPath(physical))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 30; i++ {
		_ = os.Remove(alias)
		if err := os.Symlink(physical, alias); err != nil {
			t.Fatal(err)
		}
		start, stop, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			select {
			case <-start:
			case <-stop:
				return
			}
			for {
				select {
				case <-stop:
					return
				default:
					_ = os.Remove(alias)
					_ = os.Symlink(outside, alias)
					_ = os.Remove(alias)
					_ = os.Symlink(physical, alias)
				}
			}
		}()
		_ = writeManagedEnvironment(alias, originalData, func() { close(start) })
		close(stop)
		<-done
		if data, err := os.ReadFile(sentinel); err != nil || strings.TrimSpace(string(data)) != "outside-untouched" {
			t.Fatalf("iteration %d wrote outside pinned root: %q, %v", i, data, err)
		}
	}
}
