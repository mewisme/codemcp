package secretinventory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

type SQLiteCutoverReadiness struct {
	Ready           bool `json:"ready"`
	SourceFiles     int  `json:"source_files"`
	VerifiedRecords int  `json:"verified_records"`
}

// CheckSQLiteCutoverReadiness does not activate SQLite or modify released
// credentials. It holds both config and file-writer locks so a verified
// ciphertext snapshot cannot change during its comparison.
func CheckSQLiteCutoverReadiness(ctx context.Context, root string) (SQLiteCutoverReadiness, error) {
	if ctx == nil || root == "" {
		return SQLiteCutoverReadiness{}, errors.New("credential cutover check requires context and a config root")
	}
	if err := config.ValidateExistingRootState(root); err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	var result SQLiteCutoverReadiness
	err := config.WithRootTransaction(root, func() error {
		return secretstore.WithExclusiveFileSnapshot(root, func(source *secretstore.Store) error {
			inventory, err := Inventory(root)
			if err != nil {
				return fmt.Errorf("inspect released credentials: %w", err)
			}
			files, err := source.InspectEncryptedSourceFiles(Names(inventory))
			if err != nil {
				return fmt.Errorf("verify complete released ciphertext inventory: %w", err)
			}
			registry, err := secretstore.OpenCredentialRegistry(root)
			if err != nil {
				return err
			}
			defer registry.Close()
			integrity, err := registry.VerifyIntegrity(ctx)
			if err != nil {
				return err
			}
			if integrity.Accounts != len(files) || integrity.Revisions != len(files) ||
				integrity.Migrations != len(files) {
				return fmt.Errorf("%w: staged SQLite inventory differs from released source", secretstore.ErrRegistryRecoveryRequired)
			}
			batches, err := registry.VerifiedMigrationBatchCount(ctx)
			if err != nil {
				return err
			}
			if batches == 0 {
				return fmt.Errorf("%w: no verified migration backup", secretstore.ErrRegistryRecoveryRequired)
			}
			if err := registry.VerifyEncryptedSourceBackup(ctx, files); err != nil {
				return fmt.Errorf("%w: no intact matching encrypted source backup", secretstore.ErrRegistryRecoveryRequired)
			}
			owned := make(map[string]Descriptor, len(inventory))
			for _, descriptor := range inventory {
				owned[descriptor.Account] = descriptor
			}
			for _, file := range files {
				descriptor, exists := owned[file.Account]
				if !exists || !descriptor.Present {
					return fmt.Errorf("%w: source account lacks an inventory owner", secretstore.ErrRegistryRecoveryRequired)
				}
				digest, err := hex.DecodeString(file.SHA256)
				if err != nil || len(digest) != sha256.Size {
					return fmt.Errorf("%w: source digest invalid", secretstore.ErrRegistryRecoveryRequired)
				}
				value, err := source.Get(file.Account)
				if err != nil {
					return fmt.Errorf("%w: released source became unreadable", secretstore.ErrRegistryRecoveryRequired)
				}
				if err := registry.VerifyStagedSourceCredential(ctx, descriptor.Domain, file.Account, value, digest); err != nil {
					return fmt.Errorf("%w: staged value or ciphertext source digest differs", secretstore.ErrRegistryRecoveryRequired)
				}
			}
			result = SQLiteCutoverReadiness{Ready: true, SourceFiles: len(files), VerifiedRecords: len(files)}
			return nil
		})
	})
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	return result, nil
}
