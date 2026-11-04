package secretinventory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

type SQLiteStageResult struct {
	BackupPath  string `json:"backup_path"`
	SourceFiles int    `json:"source_files"`
	Imported    int    `json:"imported"`
	Verified    int    `json:"verified"`
	Active      bool   `json:"active"`
}

// StageEncryptedSQLite is explicitly opt-in. A canonical configuration lock
// fences config/metadata writers, and a distinct cross-process SecretStore
// writer lock fences all released encrypted file mutations throughout source
// backup and import. The production backend remains the released file store.
func StageEncryptedSQLite(ctx context.Context, root string) (SQLiteStageResult, error) {
	if ctx == nil || root == "" {
		return SQLiteStageResult{}, errors.New("SQLite stage requires context and config root")
	}
	if err := config.ValidateExistingRootState(root); err != nil {
		return SQLiteStageResult{}, err
	}
	var result SQLiteStageResult
	err := config.WithRootTransaction(root, func() error {
		return secretstore.WithExclusiveFileSnapshot(root, func(source *secretstore.Store) error {
			inventory, err := Inventory(root)
			if err != nil {
				return fmt.Errorf("inspect released credential inventory: %w", err)
			}
			backup, err := source.BackupEncryptedSourceFiles(Names(inventory))
			if err != nil {
				return fmt.Errorf("backup all released ciphertext before staging: %w", err)
			}
			result.BackupPath = backup.Path
			result.SourceFiles = len(backup.Files)
			owned := make(map[string]Descriptor, len(inventory))
			for _, item := range inventory {
				owned[item.Account] = item
			}
			databasePath := filepath.Join(root, "state", "credentials.sqlite")
			_, statErr := os.Lstat(databasePath)
			var registry *secretstore.CredentialRegistry
			if errors.Is(statErr, os.ErrNotExist) {
				registry, err = secretstore.CreateCredentialRegistry(root)
			} else if statErr == nil {
				registry, err = secretstore.OpenCredentialRegistry(root)
			} else {
				return statErr
			}
			if err != nil {
				return err
			}
			defer registry.Close()
			for _, file := range backup.Files {
				descriptor, found := owned[file.Account]
				if !found || !descriptor.Present {
					return errors.New("released source ciphertext is missing its verified inventory owner")
				}
				digest, err := hex.DecodeString(file.SHA256)
				if err != nil || len(digest) != sha256.Size {
					return errors.New("invalid released source ciphertext digest")
				}
				value, err := source.Get(file.Account)
				if err != nil {
					return fmt.Errorf("source credential disappeared during locked staging: %w", err)
				}
				imported, err := registry.StageLegacyCredential(ctx, descriptor.Domain, file.Account, value, digest)
				if err != nil {
					return fmt.Errorf("stage encrypted credential account: %w", err)
				}
				if imported {
					result.Imported++
				}
				result.Verified++
			}
			status, err := registry.VerifyIntegrity(ctx)
			if err != nil {
				return err
			}
			if status.Migrations != result.Verified {
				return errors.New("staged registry migration journal differs from the current released source snapshot")
			}
			manifestBytes, err := os.ReadFile(filepath.Join(backup.Path, "manifest.json"))
			if err != nil {
				return err
			}
			manifestDigest := sha256.Sum256(manifestBytes)
			if err := registry.RecordVerifiedMigrationBatch(ctx, manifestDigest[:], filepath.Base(backup.Path), result.Verified); err != nil {
				return err
			}
			// Do not silently activate the registry or remove released source.
			result.Active = false
			return nil
		})
	})
	if err != nil {
		return SQLiteStageResult{}, err
	}
	return result, nil
}
