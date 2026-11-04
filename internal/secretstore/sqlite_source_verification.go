package secretstore

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func (r *CredentialRegistry) VerifyStagedSourceCredential(ctx context.Context, scope Domain, account, value string, sourceDigest []byte) error {
	if ctx == nil || len(sourceDigest) != sha256.Size {
		return ErrRegistryRecoveryRequired
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return err
	}
	var recordedDigest []byte
	var status string
	if err := r.db.QueryRowContext(ctx,
		"SELECT source_digest,status FROM credential_migration_journal WHERE source_key=?", accountKey).
		Scan(&recordedDigest, &status); err != nil {
		return errors.Join(ErrRegistryRecoveryRequired, err)
	}
	if status != "verified" || !hmac.Equal(recordedDigest, sourceDigest) {
		return ErrRegistryRecoveryRequired
	}
	actual, selected, err := r.GetCredential(ctx, scope, account)
	if err != nil {
		return errors.Join(ErrRegistryRecoveryRequired, err)
	}
	current, err := r.CredentialRevision(ctx, scope, account)
	if err != nil || selected != 1 || current != 1 || !hmac.Equal([]byte(actual), []byte(value)) {
		return ErrRegistryRecoveryRequired
	}
	return nil
}

func (r *CredentialRegistry) VerifyEncryptedSourceBackup(ctx context.Context, files []SourceCiphertextFile) error {
	if ctx == nil || r == nil || r.db == nil {
		return ErrUnavailable
	}
	rows, err := r.db.QueryContext(ctx,
		"SELECT manifest_digest,backup_label,source_count FROM credential_migration_batches WHERE status='verified'")
	if err != nil {
		return err
	}
	defer rows.Close()
	root, err := os.OpenRoot(r.root)
	if err != nil {
		return err
	}
	defer root.Close()
	for rows.Next() {
		var digest []byte
		var label string
		var count int
		if err := rows.Scan(&digest, &label, &count); err != nil {
			return err
		}
		if count != len(files) || len(digest) != sha256.Size ||
			!strings.HasPrefix(label, "source-") || len(label) != len("source-")+24 {
			continue
		}
		if _, err := hex.DecodeString(strings.TrimPrefix(label, "source-")); err != nil {
			continue
		}
		if verifiedSourceBackup(root, label, digest, files) {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return ErrRegistryRecoveryRequired
}

func verifiedSourceBackup(root *os.Root, label string, digest []byte, files []SourceCiphertextFile) bool {
	parent := filepath.Join("state", "credential-backups")
	directory := filepath.Join(parent, label)
	for _, path := range []string{parent, directory} {
		info, err := root.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 ||
			(runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
			return false
		}
	}
	manifest, err := readRootedSecretFile(root, filepath.Join(directory, "manifest.json"), maxSecretEnvelopeSize)
	if err != nil {
		return false
	}
	checksum := sha256.Sum256(manifest)
	if !hmac.Equal(checksum[:], digest) {
		return false
	}
	var decoded struct {
		Version int                    `json:"version"`
		Files   []SourceCiphertextFile `json:"files"`
	}
	if err := json.Unmarshal(manifest, &decoded); err != nil || decoded.Version != 1 || len(decoded.Files) != len(files) {
		return false
	}
	for index, expected := range files {
		actual := decoded.Files[index]
		if actual.FileName != expected.FileName || actual.SHA256 != expected.SHA256 ||
			filepath.Base(expected.FileName) != expected.FileName {
			return false
		}
		ciphertext, err := readRootedSecretFile(root, filepath.Join(directory, expected.FileName), maxSecretEnvelopeSize)
		if err != nil {
			return false
		}
		checksum := sha256.Sum256(ciphertext)
		encoded := hex.EncodeToString(checksum[:])
		if encoded != expected.SHA256 {
			return false
		}
	}
	return true
}
