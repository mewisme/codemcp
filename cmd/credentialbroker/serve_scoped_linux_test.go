//go:build linux

package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func scopedKeyFixture(t *testing.T) (string, string) {
	t.Helper()
	base, err := filepath.Abs("../../.cm")
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp(base, "scope-key-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	path := filepath.Join(root, "operation.key")
	if err := os.WriteFile(path, bytes.Repeat([]byte{0x91}, 32), 0400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	return root, path
}

func TestScopedKeyReadRequiresBrokerOwnerPrivateFile(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root, path := scopedKeyFixture(t)
	key, err := readBrokerScopeKey(path, os.Getuid())
	if err != nil || len(key) != 32 || !bytes.Equal(key, bytes.Repeat([]byte{0x91}, 32)) {
		t.Fatalf("valid broker-owned key refused: bytes=%d err=%v", len(key), err)
	}
	clear(key)
	if _, err := readBrokerScopeKey(path, os.Getuid()+1); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("foreign principal key accepted: %v", err)
	}
	for _, mode := range []os.FileMode{0600, 0440, 0644, 0000} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if _, err := readBrokerScopeKey(path, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
			t.Fatalf("key mode %04o accepted: %v", mode, err)
		}
	}
	if err := os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := readBrokerScopeKey(path, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("traversable private key directory accepted: %v", err)
	}
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/hosts", path); err != nil {
		t.Fatal(err)
	}
	if _, err := readBrokerScopeKey(path, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("key symlink accepted: %v", err)
	}
}

func TestScopedKeyRejectsWrongLengthAndUnsafePaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	_, path := scopedKeyFixture(t)
	for _, bad := range []string{"", "relative.key", "/", path + "/..", path + "//"} {
		if _, err := readBrokerScopeKey(bad, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
			t.Fatalf("unsafe key path %q accepted: %v", bad, err)
		}
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, bytes.Repeat([]byte{0x99}, 33), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	if _, err := readBrokerScopeKey(path, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("33-byte scoped key accepted: %v", err)
	}
	for _, fs := range []uint32{0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e} {
		if trustedScopedKeyFilesystem(fs) {
			t.Fatalf("unsafe key filesystem %#x accepted", fs)
		}
	}
}

func TestScopedKeyRejectsSymlinkedAncestorAndHardlinks(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root, keyPath := scopedKeyFixture(t)
	ancestor := filepath.Join(root, "owned")
	if err := os.Mkdir(ancestor, 0700); err != nil {
		t.Fatal(err)
	}
	inner := filepath.Join(ancestor, "nested")
	if err := os.Mkdir(inner, 0700); err != nil {
		t.Fatal(err)
	}
	privateKey := filepath.Join(inner, "key")
	if err := os.Rename(keyPath, privateKey); err != nil {
		t.Fatal(err)
	}
	key, err := readProtectedScopeKey(privateKey, os.Getuid())
	if err != nil || len(key) != 32 {
		t.Fatalf("nested private key rejected: err=%v", err)
	}
	clear(key)
	linkDir := filepath.Join(root, "link-parent")
	if err := os.Symlink(inner, linkDir); err != nil {
		t.Fatal(err)
	}
	if _, err := readProtectedScopeKey(filepath.Join(linkDir, "key"), os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("symlink ancestor unexpectedly trusted: %v", err)
	}
	additionalLink := filepath.Join(inner, "hardlink")
	if err := os.Link(privateKey, additionalLink); err != nil {
		t.Fatal(err)
	}
	if _, err := readProtectedScopeKey(privateKey, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("multiply linked key unexpectedly trusted: %v", err)
	}
	if err := os.Remove(additionalLink); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(ancestor, 0770); err != nil {
		t.Fatal(err)
	}
	if _, err := readProtectedScopeKey(privateKey, os.Getuid()); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("group-writable ancestor unexpectedly trusted: %v", err)
	}
}

func TestScopedInspectionFlagsFailClosed(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, args := range [][]string{
		{"--scope-auth-key-file", "/var/lib/codemcp/key"},
		{"--scope-nonce-dir", "/var/lib/codemcp/nonces"},
		{"--scope-domain", "workspace"},
		{"--scope-account", "account"},
		{"--scope-name", "scope"},
		{"--inspect-scope", "--status"},
		{"--inspect-scope", "--serve-scoped-inspection"},
		{"--inspect-scope", "--diagnose"},
		{"--inspect-scope", "--scope-nonce-dir", "/var/lib/codemcp/nonce"},
		{"--inspect-scope", "--preview-provisioning"},
		{"--inspect-scope", "--verify-storage"},
		{"--serve-scoped-inspection", "--status"},
		{"--serve-scoped-inspection", "--diagnose"},
		{"--serve-scoped-inspection", "--verify-storage"},
		{"--serve-scoped-inspection", "--preview-provisioning"},
		{"--serve-scoped-inspection", "--inspect-provisioning"},
		{"--serve-scoped-inspection", "--provision-operation", "install"},
		{"--serve-scoped-inspection", "--worker-uid", "1009"},
	} {
		if err := run(t.Context(), args); err == nil {
			t.Fatalf("unsafe scoped command flags accepted: %v", args)
		}
	}
}
