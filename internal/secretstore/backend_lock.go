package secretstore

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/oslock"
)

func (b *fileBackend) withWriteLock(run func() error) error {
	b.txMu.Lock()
	defer b.txMu.Unlock()
	absolute, err := filepath.Abs(b.configRoot)
	if err != nil {
		return err
	}
	identity := filepath.Clean(absolute)
	if runtime.GOOS == "windows" {
		identity = strings.ToLower(identity)
	}
	hash := sha256.Sum256([]byte(identity))
	path := filepath.Join(filepath.Dir(identity), ".cm-secret-write-"+hex.EncodeToString(hash[:8])+".lock")
	if err := validateSecretWriteLock(path); err != nil {
		return err
	}
	lock, err := oslock.Acquire(path, oslock.Exclusive)
	if err != nil {
		return fmt.Errorf("lock secret file mutations: %w", err)
	}
	defer lock.Release()
	if err := validateSecretWriteLock(path); err != nil {
		return err
	}
	same, err := lock.SameFile(path)
	if err != nil || !same {
		return fmt.Errorf("secret mutation lock identity changed: %w", errors.Join(err, errors.New("lock file mismatch")))
	}
	return run()
}

func validateSecretWriteLock(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		return errors.New("refusing unsafe secret mutation lock file")
	}
	return nil
}

// WithExclusiveFileSnapshot fences file-backed SecretStore writes for the
// duration of a read-only snapshot callback, including other CodeMCP
// processes using the same configuration root. Do not mutate secrets inside
// the callback; it holds the backend's non-reentrant transaction mutex.
func WithExclusiveFileSnapshot(root string, read func(*Store) error) error {
	if strings.TrimSpace(root) == "" || read == nil {
		return errors.New("secret snapshot root and callback are required")
	}
	store := New(root)
	if err := store.ready("snapshot", ""); err != nil {
		return err
	}
	backend, ok := store.backend.(*fileBackend)
	if !ok {
		return errors.New("secret snapshot requires the released file backend")
	}
	return backend.withWriteLock(func() error { return read(store) })
}

// WithExclusiveCredentialWriterFence is for recovery paths that must hold
// the released file writer lock while an SQLite cutover marker is present.
// The callback must not mutate released credentials.
func WithExclusiveCredentialWriterFence(root string, run func() error) error {
	if strings.TrimSpace(root) == "" || run == nil || !configformat.IsManagedRoot(root) {
		return ErrRegistryRecoveryRequired
	}
	return newFileBackend(root).(*fileBackend).withWriteLock(run)
}
