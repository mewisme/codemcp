//go:build linux

package provision

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func brokerFixture(t *testing.T) (Config, [32]byte) {
	t.Helper()
	if os.Getuid() == 0 {
		t.Skip("dedicated non-root broker UID is required")
	}
	base := t.TempDir()
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(base, "broker-storage")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	var key [32]byte
	for i := range key {
		key[i] = byte(i + 1)
	}
	keyPath := filepath.Join(root, "master.key")
	writeFixtureFile(t, keyPath, key[:], 0400)
	dbPath := filepath.Join(root, "vault.sqlite")
	db := make([]byte, 4096)
	copy(db, []byte("SQLite format 3\x00"))
	writeFixtureFile(t, dbPath, db, 0600)
	uid := os.Getuid()
	controller := uid + 1
	worker := uid + 2
	return Config{
		StorageRoot:   root,
		KeyPath:       keyPath,
		DatabasePath:  dbPath,
		BrokerUID:     uid,
		ControllerUID: controller,
		WorkerUID:     worker,
	}, key
}

func writeFixtureFile(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func expectStorageError(t *testing.T, cfg Config, expected error) {
	t.Helper()
	if err := ValidateStorage(cfg); !errors.Is(err, expected) {
		t.Fatalf("ValidateStorage: got %v, want %v", err, expected)
	}
	key, err := LoadBrokerKey(cfg)
	if !errors.Is(err, expected) {
		t.Fatalf("LoadBrokerKey: got %v, want %v", err, expected)
	}
	if key != ([32]byte{}) {
		t.Fatal("rejected key load must return zero key")
	}
}

func TestProvisionedStorageAcceptsProtectedFixture(t *testing.T) {
	cfg, expected := brokerFixture(t)
	if err := ValidateStorage(cfg); err != nil {
		t.Fatal(err)
	}
	key, err := LoadBrokerKey(cfg)
	if err != nil || key != expected {
		t.Fatalf("key retrieval failed: %v", err)
	}
	for _, path := range []string{cfg.DatabasePath + "-wal", cfg.DatabasePath + "-shm"} {
		writeFixtureFile(t, path, []byte("synthetic"), 0600)
	}
	if err := ValidateStorage(cfg); err != nil {
		t.Fatalf("protected sidecars rejected: %v", err)
	}
}

func TestProtectedStorageRejectsSharedFilesystemTypes(t *testing.T) {
	for _, kind := range []int64{0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e} {
		if protectedStorageFilesystem(kind) {
			t.Fatalf("shared filesystem %#x accepted for protected key custody", kind)
		}
	}
	unsigned := uint32(0xff534d42)
	if protectedStorageFilesystem(int64(int32(unsigned))) {
		t.Fatal("signed 32-bit SMB filesystem type accepted")
	}
	for _, kind := range []int64{0xef53, 0x58465342, 0x9123683e, 0x01021994} {
		if !protectedStorageFilesystem(kind) {
			t.Fatalf("local filesystem %#x rejected", kind)
		}
	}
}

func TestProvisionRejectsUntrustedIdentity(t *testing.T) {
	cfg, _ := brokerFixture(t)
	tests := []struct {
		name   string
		change func(*Config)
	}{
		{"root", func(c *Config) { c.BrokerUID = 0 }},
		{"wrong_broker", func(c *Config) { c.BrokerUID++ }},
		{"controller_equals_broker", func(c *Config) { c.ControllerUID = c.BrokerUID }},
		{"worker_equals_broker", func(c *Config) { c.WorkerUID = c.BrokerUID }},
		{"worker_equals_controller", func(c *Config) { c.WorkerUID = c.ControllerUID }},
		{"worker_unspecified", func(c *Config) { c.WorkerUID = 0 }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			broken := cfg
			tt.change(&broken)
			expectStorageError(t, broken, ErrIdentity)
		})
	}
}

func TestProvisionRejectsNonCanonicalPaths(t *testing.T) {
	cfg, _ := brokerFixture(t)
	cases := []struct {
		name   string
		change func(*Config)
	}{
		{"relative_root", func(c *Config) { c.StorageRoot = "vault" }},
		{"relative_key", func(c *Config) { c.KeyPath = "master.key" }},
		{"escaped_key", func(c *Config) { c.KeyPath += "/../master.key" }},
		{"different_directory", func(c *Config) { c.KeyPath = filepath.Join(filepath.Dir(c.StorageRoot), "master.key") }},
		{"db_is_key", func(c *Config) { c.DatabasePath = c.KeyPath }},
		{"key_is_sidecar", func(c *Config) { c.KeyPath = c.DatabasePath + "-wal" }},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			bad := cfg
			tt.change(&bad)
			expectStorageError(t, bad, ErrUnsafePath)
		})
	}
}

func TestProvisionRejectsUnsafeFilesystem(t *testing.T) {
	cases := []struct {
		name   string
		change func(*testing.T, *Config)
	}{
		{"root_permissions", func(t *testing.T, c *Config) {
			if err := os.Chmod(c.StorageRoot, 0750); err != nil {
				t.Fatal(err)
			}
		}},
		{"key_permissions", func(t *testing.T, c *Config) {
			if err := os.Chmod(c.KeyPath, 0644); err != nil {
				t.Fatal(err)
			}
		}},
		{"db_permissions", func(t *testing.T, c *Config) {
			if err := os.Chmod(c.DatabasePath, 0660); err != nil {
				t.Fatal(err)
			}
		}},
		{"key_short", func(t *testing.T, c *Config) {
			if err := os.Remove(c.KeyPath); err != nil {
				t.Fatal(err)
			}
			writeFixtureFile(t, c.KeyPath, []byte("short"), 0400)
		}},
		{"key_symlink", func(t *testing.T, c *Config) {
			if err := os.Remove(c.KeyPath); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("/etc/passwd", c.KeyPath); err != nil {
				t.Fatal(err)
			}
		}},
		{"db_symlink", func(t *testing.T, c *Config) {
			if err := os.Remove(c.DatabasePath); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("/etc/passwd", c.DatabasePath); err != nil {
				t.Fatal(err)
			}
		}},
		{"wal_symlink", func(t *testing.T, c *Config) {
			if err := os.Symlink("/etc/passwd", c.DatabasePath+"-wal"); err != nil {
				t.Fatal(err)
			}
		}},
		{"shm_symlink", func(t *testing.T, c *Config) {
			if err := os.Symlink("missing-target", c.DatabasePath+"-shm"); err != nil {
				t.Fatal(err)
			}
		}},
		{"wal_permissions", func(t *testing.T, c *Config) { writeFixtureFile(t, c.DatabasePath+"-wal", []byte("synthetic"), 0644) }},
		{"key_hardlink", func(t *testing.T, c *Config) {
			if err := os.Link(c.KeyPath, filepath.Join(c.StorageRoot, "alias.key")); err != nil {
				t.Fatal(err)
			}
		}},
		{"db_hardlink", func(t *testing.T, c *Config) {
			if err := os.Link(c.DatabasePath, filepath.Join(c.StorageRoot, "alias.sqlite")); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			cfg, _ := brokerFixture(t)
			tt.change(t, &cfg)
			expectStorageError(t, cfg, ErrUnsafePath)
		})
	}
}

func TestProvisionRejectsUntrustedParentAndLinkedRoot(t *testing.T) {
	t.Run("unsafe_parent", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		parent := filepath.Join(filepath.Dir(cfg.StorageRoot), "writable-parent")
		if err := os.Mkdir(parent, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(parent, 0777); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(parent, 0700) })
		newRoot := filepath.Join(parent, "broker-storage")
		if err := os.Rename(cfg.StorageRoot, newRoot); err != nil {
			t.Fatal(err)
		}
		cfg.StorageRoot = newRoot
		cfg.KeyPath = filepath.Join(newRoot, "master.key")
		cfg.DatabasePath = filepath.Join(newRoot, "vault.sqlite")
		expectStorageError(t, cfg, ErrUnsafePath)
	})
	t.Run("linked_root", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		linked := filepath.Join(filepath.Dir(cfg.StorageRoot), "storage-link")
		if err := os.Symlink(cfg.StorageRoot, linked); err != nil {
			t.Fatal(err)
		}
		cfg.StorageRoot = linked
		cfg.KeyPath = filepath.Join(linked, "master.key")
		cfg.DatabasePath = filepath.Join(linked, "vault.sqlite")
		expectStorageError(t, cfg, ErrUnsafePath)
	})
}

func TestProvisionDistinguishesMissingAndDamagedDatabase(t *testing.T) {
	t.Run("missing_key_fails_without_replacement", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		if err := os.Remove(cfg.KeyPath); err != nil {
			t.Fatal(err)
		}
		expectStorageError(t, cfg, ErrUnprovisioned)
		if _, err := os.Lstat(cfg.KeyPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("missing key must not be replaced: %v", err)
		}
	})
	t.Run("zero_key_is_not_a_provisioned_secret", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		if err := os.Remove(cfg.KeyPath); err != nil {
			t.Fatal(err)
		}
		writeFixtureFile(t, cfg.KeyPath, make([]byte, 32), 0400)
		if err := ValidateStorage(cfg); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("storage attestation accepted an all-zero key: %v", err)
		}
		key, err := LoadBrokerKey(cfg)
		if !errors.Is(err, ErrUnprovisioned) || key != ([32]byte{}) {
			t.Fatalf("broker accepted an uninitialized all-zero key: %v", err)
		}
	})
	t.Run("missing_requires_explicit_opt_in", func(t *testing.T) {
		cfg, expectedKey := brokerFixture(t)
		if err := os.Remove(cfg.DatabasePath); err != nil {
			t.Fatal(err)
		}
		expectStorageError(t, cfg, ErrUnprovisioned)
		cfg.AllowMissingDatabase = true
		if err := ValidateStorage(cfg); err != nil {
			t.Fatal(err)
		}
		key, err := LoadBrokerKey(cfg)
		if err != nil || key != expectedKey {
			t.Fatalf("explicitly uninitialized storage failed: %v", err)
		}
	})
	t.Run("orphan_wal", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		if err := os.Remove(cfg.DatabasePath); err != nil {
			t.Fatal(err)
		}
		writeFixtureFile(t, cfg.DatabasePath+"-wal", []byte("synthetic"), 0600)
		cfg.AllowMissingDatabase = true
		expectStorageError(t, cfg, ErrIncompatible)
	})
	t.Run("invalid_sqlite_header", func(t *testing.T) {
		cfg, _ := brokerFixture(t)
		writeFixtureFile(t, cfg.DatabasePath, bytes.Repeat([]byte{0x42}, 4096), 0600)
		expectStorageError(t, cfg, ErrIncompatible)
	})
}

func TestPrivateFileRejectsForeignOwnerAndHardlinks(t *testing.T) {
	st := unix.Stat_t{Mode: unix.S_IFREG | privateKeyMode, Uid: 123, Nlink: 1, Size: 32}
	if !privateRegularFile(&st, 123, privateKeyMode, 32) {
		t.Fatal("synthetic private file incorrectly rejected")
	}
	st.Uid = 124
	if privateRegularFile(&st, 123, privateKeyMode, 32) {
		t.Fatal("foreign owner accepted")
	}
	st.Uid = 123
	st.Nlink = 2
	if privateRegularFile(&st, 123, privateKeyMode, 32) {
		t.Fatal("hardlinked file accepted")
	}
}

func TestSafeAncestorRequiresTrustedOwnershipAndMode(t *testing.T) {
	const brokerUID = 123
	cases := []struct {
		name string
		mode uint32
		uid  uint32
		want bool
	}{
		{"broker_private", unix.S_IFDIR | 0700, brokerUID, true},
		{"broker_group_writable", unix.S_IFDIR | 0775, brokerUID, false},
		{"broker_sticky_writable", unix.S_IFDIR | 01777, brokerUID, false},
		{"root_sticky_writable", unix.S_IFDIR | 01777, 0, true},
		{"root_writable_without_sticky", unix.S_IFDIR | 0777, 0, false},
		{"foreign_owner", unix.S_IFDIR | 0755, brokerUID + 1, false},
		{"non_directory", unix.S_IFREG | 0700, brokerUID, false},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			st := unix.Stat_t{Mode: tt.mode, Uid: tt.uid}
			if got := safeAncestor(&st, brokerUID); got != tt.want {
				t.Fatalf("safeAncestor(mode=%#o, uid=%d) = %t, want %t", tt.mode, tt.uid, got, tt.want)
			}
		})
	}
}

func TestPrivateStorageRootRequiresExactOwnershipAndMode(t *testing.T) {
	st := unix.Stat_t{Mode: unix.S_IFDIR | privateDirectoryMode, Uid: 123}
	if !privateStorageRoot(&st, 123) {
		t.Fatal("protected broker-owned directory incorrectly rejected")
	}
	st.Mode |= 0020
	if privateStorageRoot(&st, 123) {
		t.Fatal("group-writable storage directory accepted")
	}
	st.Mode = unix.S_IFDIR | privateDirectoryMode
	st.Uid = 124
	if privateStorageRoot(&st, 123) {
		t.Fatal("storage directory with incorrect owner accepted")
	}
}
