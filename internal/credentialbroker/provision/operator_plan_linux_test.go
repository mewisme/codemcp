//go:build linux

package provision

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func aliasTestPaths(t *testing.T) []string {
	t.Helper()
	base := t.TempDir()
	dirs := []string{"runtime-broker", "runtime-controller", "runtime-worker", "storage"}
	paths := make([]string, 0, 8)
	for _, name := range dirs {
		path := filepath.Join(base, name)
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, path)
	}
	key := filepath.Join(paths[3], "master.key")
	db := filepath.Join(paths[3], "vault.sqlite")
	for _, file := range []string{key, db} {
		if err := os.WriteFile(file, []byte("protected fixture, not a real key"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return append(paths, key, db, db+"-wal", db+"-shm")
}

func TestOperatorAliasInspectionRejectsSymlinksAndHardlinks(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	t.Run("no_alias_and_no_mutation", func(t *testing.T) {
		paths := aliasTestPaths(t)
		before, err := os.ReadFile(paths[4])
		if err != nil {
			t.Fatal(err)
		}
		if err := inspectOperatorPathAliases(paths, nil); err != nil {
			t.Fatal(err)
		}
		after, err := os.ReadFile(paths[4])
		if err != nil || !bytes.Equal(before, after) {
			t.Fatalf("inspection changed key fixture: %v", err)
		}
		for _, path := range paths[6:] {
			if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("inspection created sidecar %q: %v", path, err)
			}
		}
	})
	t.Run("linked_runtime", func(t *testing.T) {
		paths := aliasTestPaths(t)
		alias := filepath.Join(filepath.Dir(paths[0]), "runtime-alias")
		if err := os.Symlink(paths[0], alias); err != nil {
			t.Fatal(err)
		}
		paths[0] = alias
		if err := inspectOperatorPathAliases(paths, nil); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("symlink alias accepted: %v", err)
		}
	})
	t.Run("linked_storage_ancestor", func(t *testing.T) {
		paths := aliasTestPaths(t)
		base := filepath.Dir(paths[3])
		alias := filepath.Join(base, "storage-alias")
		if err := os.Symlink(paths[3], alias); err != nil {
			t.Fatal(err)
		}
		paths[3] = alias
		paths[4] = filepath.Join(alias, "master.key")
		paths[5] = filepath.Join(alias, "vault.sqlite")
		paths[6] = paths[5] + "-wal"
		paths[7] = paths[5] + "-shm"
		if err := inspectOperatorPathAliases(paths, nil); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("linked ancestor accepted: %v", err)
		}
	})
	t.Run("hardlinked_key", func(t *testing.T) {
		paths := aliasTestPaths(t)
		if err := os.Link(paths[4], paths[4]+".alias"); err != nil {
			t.Fatal(err)
		}
		if err := inspectOperatorPathAliases(paths, nil); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("hardlinked key accepted: %v", err)
		}
	})
	t.Run("hardlinked_database", func(t *testing.T) {
		paths := aliasTestPaths(t)
		if err := os.Link(paths[5], paths[5]+".alias"); err != nil {
			t.Fatal(err)
		}
		if err := inspectOperatorPathAliases(paths, nil); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("hardlinked database accepted: %v", err)
		}
	})
	t.Run("symlink_to_operator_home", func(t *testing.T) {
		paths := aliasTestPaths(t)
		operatorRoot := filepath.Join(filepath.Dir(paths[3]), "operator-home")
		if err := os.Symlink(paths[3], operatorRoot); err != nil {
			t.Fatal(err)
		}
		if err := inspectOperatorPathAliases(paths, []string{operatorRoot}); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("operator root symlink accepted: %v", err)
		}
	})
	t.Run("file_used_as_directory", func(t *testing.T) {
		paths := aliasTestPaths(t)
		paths[0] = paths[4]
		if err := inspectOperatorPathAliases(paths, nil); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("file used as directory: %v", err)
		}
	})
}

func TestOperatorPreviewDoesNotCreateMissingSystemResources(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	name := fmt.Sprintf("operator-preview-unwritten-%d", os.Getpid())
	req.Runtime.Broker = "/run/codemcp/" + name + "-broker"
	req.Runtime.Controller = "/run/codemcp/" + name + "-controller"
	req.Runtime.Worker = "/run/codemcp/" + name + "-worker"
	req.Storage.StorageRoot = "/var/lib/codemcp/" + name
	req.Storage.KeyPath = req.Storage.StorageRoot + "/master.key"
	req.Storage.DatabasePath = req.Storage.StorageRoot + "/vault.sqlite"
	for _, path := range []string{req.Runtime.Broker, req.Runtime.Controller, req.Runtime.Worker, req.Storage.StorageRoot} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Skipf("test-owned resource path exists unexpectedly: %s (%v)", path, err)
		}
	}
	if _, err := PreviewOperatorProvisioning(req); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{req.Runtime.Broker, req.Runtime.Controller, req.Runtime.Worker, req.Storage.StorageRoot, req.Storage.KeyPath, req.Storage.DatabasePath} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("preview created protected resource %q: %v", path, err)
		}
	}
}
