package secretinventory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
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
			var err error
			result, err = checkSQLiteCutoverLocked(ctx, root, source)
			return err
		})
	})
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	return result, nil
}

func checkSQLiteCutoverLocked(ctx context.Context, root string, source *secretstore.Store) (SQLiteCutoverReadiness, error) {
	inventory, err := Inventory(root)
	if err != nil {
		return SQLiteCutoverReadiness{}, fmt.Errorf("inspect released credentials: %w", err)
	}
	files, err := source.InspectEncryptedSourceFiles(Names(inventory))
	if err != nil {
		return SQLiteCutoverReadiness{}, fmt.Errorf("verify complete released ciphertext inventory: %w", err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	defer registry.Close()
	integrity, err := registry.VerifyIntegrity(ctx)
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	if integrity.Accounts != len(files) || integrity.Revisions != len(files) ||
		integrity.Migrations != len(files) {
		return SQLiteCutoverReadiness{}, fmt.Errorf("%w: staged SQLite inventory differs from released source", secretstore.ErrRegistryRecoveryRequired)
	}
	batches, err := registry.VerifiedMigrationBatchCount(ctx)
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	if batches == 0 {
		return SQLiteCutoverReadiness{}, fmt.Errorf("%w: no verified migration backup", secretstore.ErrRegistryRecoveryRequired)
	}
	if err := registry.VerifyEncryptedSourceBackup(ctx, files); err != nil {
		return SQLiteCutoverReadiness{}, fmt.Errorf("%w: no intact matching encrypted source backup", secretstore.ErrRegistryRecoveryRequired)
	}
	owned := make(map[string]Descriptor, len(inventory))
	for _, descriptor := range inventory {
		owned[descriptor.Account] = descriptor
	}
	for _, file := range files {
		descriptor, exists := owned[file.Account]
		if !exists || !descriptor.Present {
			return SQLiteCutoverReadiness{}, fmt.Errorf("%w: source account lacks an inventory owner", secretstore.ErrRegistryRecoveryRequired)
		}
		digest, err := hex.DecodeString(file.SHA256)
		if err != nil || len(digest) != sha256.Size {
			return SQLiteCutoverReadiness{}, fmt.Errorf("%w: source digest invalid", secretstore.ErrRegistryRecoveryRequired)
		}
		value, err := source.Get(file.Account)
		if err != nil {
			return SQLiteCutoverReadiness{}, fmt.Errorf("%w: released source became unreadable", secretstore.ErrRegistryRecoveryRequired)
		}
		if err := registry.VerifyStagedSourceCredential(ctx, descriptor.Domain, file.Account, value, digest); err != nil {
			return SQLiteCutoverReadiness{}, fmt.Errorf("%w: staged value or ciphertext source digest differs", secretstore.ErrRegistryRecoveryRequired)
		}
	}
	return SQLiteCutoverReadiness{Ready: true, SourceFiles: len(files), VerifiedRecords: len(files)}, nil
}

// ActivateEncryptedSQLite requires an explicit trusted drain gate supplied by
// the caller. The caller must stop older clients that cannot observe the
// backend fence before authorizing this irreversible authority transition.
// An interrupted activation remains fenced and requires manual recovery.
func ActivateEncryptedSQLite(ctx context.Context, root string, verifyDrained func(context.Context) error) (SQLiteCutoverReadiness, error) {
	if ctx == nil || root == "" || verifyDrained == nil {
		return SQLiteCutoverReadiness{}, errors.New("SQLite activation requires a root, context and trusted runtime-drain gate")
	}
	if err := config.ValidateExistingRootState(root); err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	var result SQLiteCutoverReadiness
	err := config.WithRootTransaction(root, func() error {
		return secretstore.WithExclusiveFileSnapshot(root, func(source *secretstore.Store) error {
			if err := verifyDrained(ctx); err != nil {
				return fmt.Errorf("credential activation runtime-drain gate rejected: %w", err)
			}
			verified, err := checkSQLiteCutoverLocked(ctx, root, source)
			if err != nil {
				return err
			}
			registry, err := secretstore.OpenCredentialRegistry(root)
			if err != nil {
				return err
			}
			defer registry.Close()
			if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
				return err
			}
			if err := registry.ActivateVerifiedMigrationBatches(ctx); err != nil {
				return err
			}
			if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
				return err
			}
			result = verified
			return nil
		})
	})
	if err != nil {
		return SQLiteCutoverReadiness{}, err
	}
	return result, nil
}

// AbortInterruptedSQLiteActivation recovers file authority only when the
// SQLite activation transaction never committed. Any later cutover attempt
// must reverify the file source; active SQLite mutations are never rolled back.
func AbortInterruptedSQLiteActivation(ctx context.Context, root string, verifyDrained func(context.Context) error) error {
	if ctx == nil || root == "" || verifyDrained == nil {
		return errors.New("SQLite activation abort requires a root, context and trusted runtime-drain gate")
	}
	if !configformat.IsManagedRoot(root) {
		return secretstore.ErrRegistryRecoveryRequired
	}
	return config.WithRootTransaction(root, func() error {
		return secretstore.WithExclusiveCredentialWriterFence(root, func() error {
			if err := verifyDrained(ctx); err != nil {
				return fmt.Errorf("credential activation recovery drain gate rejected: %w", err)
			}
			return secretstore.AbortPendingSQLiteBackendSelection(ctx, root)
		})
	})
}
