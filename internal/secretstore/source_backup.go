package secretstore

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/state"
)

type SourceCiphertextFile struct {
	Account  string `json:"-"`
	FileName string `json:"file_name"`
	SHA256   string `json:"sha256"`
}

type SourceCiphertextBackup struct {
	Path  string                 `json:"-"`
	Files []SourceCiphertextFile `json:"files"`
}

// BackupEncryptedSourceFiles snapshots all existing managed SecretStore
// envelopes while a caller holds WithExclusiveFileSnapshot. It rejects
// unknown/legacy filenames; explicit recovery is necessary before importing
// data that cannot be associated with a known released account. The master
// key is NOT duplicated: operators must separately preserve its identity.
func (s *Store) BackupEncryptedSourceFiles(accounts []string) (SourceCiphertextBackup, error) {
	if err := s.ready("backup", ""); err != nil {
		return SourceCiphertextBackup{}, err
	}
	b, ok := s.backend.(*fileBackend)
	if !ok {
		return SourceCiphertextBackup{}, errors.New("encrypted source backup requires released file backend")
	}
	if !configformat.IsManagedRoot(b.configRoot) {
		return SourceCiphertextBackup{}, errors.New("source backup requires initialized managed config root")
	}
	root, err := b.openConfigRoot(false)
	if err != nil {
		return SourceCiphertextBackup{}, err
	}
	defer root.Close()
	if err := ensureSecretDirectory(root, false); err != nil {
		return SourceCiphertextBackup{}, err
	}
	files, ciphertexts, err := inspectEncryptedSourceFiles(b, root, s.service, accounts, false)
	if err != nil {
		return SourceCiphertextBackup{}, err
	}
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return SourceCiphertextBackup{}, err
	}
	backupRel := filepath.Join("state", "credential-backups", "source-"+hex.EncodeToString(random[:]))
	backupParent := filepath.Dir(backupRel)
	if err := root.MkdirAll(backupParent, 0700); err != nil {
		return SourceCiphertextBackup{}, err
	}
	parentInfo, err := root.Lstat(backupParent)
	if err != nil || !parentInfo.IsDir() || parentInfo.Mode()&os.ModeSymlink != 0 ||
		(runtime.GOOS != "windows" && parentInfo.Mode().Perm()&0077 != 0) {
		return SourceCiphertextBackup{}, fmt.Errorf("credential source backup directory is not private and physical: %w", errors.Join(err, ErrRegistryRecoveryRequired))
	}
	if err := root.Mkdir(backupRel, 0700); err != nil {
		return SourceCiphertextBackup{}, err
	}
	for _, record := range files {
		relative := filepath.Join(backupRel, record.FileName)
		if err := state.WriteFileAtomicRoot(root, relative, ciphertexts[record.FileName], 0600); err != nil {
			return SourceCiphertextBackup{}, fmt.Errorf("write encrypted source backup: %w", err)
		}
		written, err := readRootedSecretFile(root, relative, maxSecretEnvelopeSize)
		if err != nil || !bytes.Equal(written, ciphertexts[record.FileName]) {
			return SourceCiphertextBackup{}, fmt.Errorf("verify encrypted source backup: %w", err)
		}
	}
	manifest := struct {
		Version int                    `json:"version"`
		Files   []SourceCiphertextFile `json:"files"`
	}{Version: 1, Files: files}
	data, err := json.Marshal(manifest)
	if err != nil {
		return SourceCiphertextBackup{}, err
	}
	data = append(data, '\n')
	if err := state.WriteFileAtomicRoot(root, filepath.Join(backupRel, "manifest.json"), data, 0600); err != nil {
		return SourceCiphertextBackup{}, err
	}
	if err := syncMasterKeyDirectories(root, backupRel); err != nil {
		return SourceCiphertextBackup{}, err
	}
	current, err := root.Open(filepath.Join(backupRel, "manifest.json"))
	if err != nil {
		return SourceCiphertextBackup{}, err
	}
	verified, err := io.ReadAll(io.LimitReader(current, int64(len(data)+1)))
	closeErr := current.Close()
	if err != nil || closeErr != nil || !bytes.Equal(verified, data) {
		return SourceCiphertextBackup{}, fmt.Errorf("source backup manifest verification failed: %w", errors.Join(err, closeErr))
	}
	return SourceCiphertextBackup{Path: filepath.Join(b.configRoot, backupRel), Files: files}, nil
}

func (s *Store) InspectEncryptedSourceFiles(accounts []string) ([]SourceCiphertextFile, error) {
	if err := s.ready("inspect", ""); err != nil {
		return nil, err
	}
	b, ok := s.backend.(*fileBackend)
	if !ok || !configformat.IsManagedRoot(b.configRoot) {
		return nil, ErrRegistryRecoveryRequired
	}
	root, err := b.openConfigRoot(false)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := ensureSecretDirectory(root, false); err != nil {
		return nil, err
	}
	files, _, err := inspectEncryptedSourceFiles(b, root, s.service, accounts, false)
	return files, err
}

func (r *CredentialRegistry) VerifyReleasedSourceForRecovery(ctx context.Context) error {
	if r == nil || r.db == nil || ctx == nil {
		return ErrUnavailable
	}
	handle, selected, err := configformat.OpenSelectedRoot(r.root)
	if !selected {
		handle, err = os.OpenRoot(r.root)
	}
	if err != nil {
		return err
	}
	defer handle.Close()
	if err := ensureSecretDirectory(handle, false); err != nil {
		return err
	}
	files, _, err := inspectEncryptedSourceFiles(newFileBackend(r.root).(*fileBackend), handle, "", nil, true)
	if err != nil {
		return err
	}
	return r.VerifyEncryptedSourceBackup(ctx, files)
}

func inspectEncryptedSourceFiles(b *fileBackend, root *os.Root, service string, accounts []string, recovery bool) ([]SourceCiphertextFile, map[string][]byte, error) {
	const sourceDir = "state/secrets"
	expected := make(map[string]string, len(accounts))
	for _, account := range accounts {
		relative, err := b.relativePath(service, account)
		if err != nil {
			return nil, nil, err
		}
		name := filepath.Base(relative)
		if previous, exists := expected[name]; exists && previous != account {
			return nil, nil, errors.New("credential account hash collision")
		}
		expected[name] = account
	}
	dir, err := root.Open(sourceDir)
	if err != nil {
		return nil, nil, err
	}
	entries, err := dir.ReadDir(-1)
	closeErr := dir.Close()
	if err != nil || closeErr != nil {
		return nil, nil, errors.Join(err, closeErr)
	}
	files := make([]SourceCiphertextFile, 0)
	ciphertexts := make(map[string][]byte)
	for _, entry := range entries {
		name := entry.Name()
		if name == masterKeyName {
			continue
		}
		if strings.HasSuffix(name, ".secret") {
			return nil, nil, errors.New("legacy secret files require explicit released-envelope migration before SQLite staging")
		}
		if !strings.HasSuffix(name, ".json") {
			return nil, nil, fmt.Errorf("unknown file in released secret directory; explicit recovery required: %s", name)
		}
		account, recognized := expected[name]
		if !recognized && !recovery {
			return nil, nil, fmt.Errorf("unrecognized stored credential; explicit recovery required for file %s", name)
		}
		relative := filepath.Join(sourceDir, name)
		data, err := readRootedSecretFile(root, relative, maxSecretEnvelopeSize)
		if err != nil {
			return nil, nil, err
		}
		if _, err := b.open(data, keyIDFromRelative(relative)); err != nil {
			return nil, nil, fmt.Errorf("verify released credential ciphertext for %s: %w", name, err)
		}
		digest := sha256.Sum256(data)
		files = append(files, SourceCiphertextFile{Account: account, FileName: name, SHA256: hex.EncodeToString(digest[:])})
		ciphertexts[name] = data
	}
	sort.Slice(files, func(i, j int) bool { return files[i].FileName < files[j].FileName })
	return files, ciphertexts, nil
}
