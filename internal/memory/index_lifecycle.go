package memory

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"sync"
)

type IndexLifecycle struct {
	Store        Store
	Index        Index
	mu           sync.Mutex
	fingerprints map[string]string
}

func NewIndexLifecycle(store Store, index Index) *IndexLifecycle {
	return &IndexLifecycle{Store: store, Index: index, fingerprints: map[string]string{}}
}

func (l *IndexLifecycle) Ensure(workspaceID string) error {
	if l == nil || l.Index == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	document, fingerprint, err := l.snapshot(workspaceID)
	if err != nil {
		return err
	}
	if current, ok := l.fingerprints[workspaceID]; ok && current == fingerprint {
		return nil
	}
	if err := l.Index.Rebuild(workspaceID, document.Entries); err != nil {
		return err
	}
	l.fingerprints[workspaceID] = fingerprint
	return nil
}

func (l *IndexLifecycle) Invalidate(workspaceID string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	delete(l.fingerprints, workspaceID)
	l.mu.Unlock()
}

func (l *IndexLifecycle) fingerprint(workspaceID string) (string, error) {
	_, fingerprint, err := l.snapshot(workspaceID)
	return fingerprint, err
}

// snapshot fingerprints precisely the document used to rebuild the index.
// Separate reads could otherwise pair a stale hash with newer memory content
// when a writer commits between fingerprint and LoadDocument.
func (l *IndexLifecycle) snapshot(workspaceID string) (Document, string, error) {
	path, err := l.Store.resolveWorkspacePath(workspaceID)
	if err != nil {
		return Document{}, "", err
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return Document{}, "", nil
	}
	if err != nil {
		return Document{}, "", err
	}
	sum := sha256.Sum256(data)
	return Parse(string(data)), hex.EncodeToString(sum[:]), nil
}
