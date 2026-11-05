package cli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/config"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/secretinventory"
	"go.mewis.me/codemcp/internal/secretstore"
	managed "go.mewis.me/codemcp/internal/service"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

func configSQLiteCommand() *cobra.Command {
	return configSQLiteCommandWithDrain(verifySQLiteRuntimeDrained)
}

func configSQLiteCommandWithDrain(verifyDrain func(context.Context, string) error) *cobra.Command {
	cmd := &cobra.Command{Use: "sqlite", Short: "Inspect, stage and activate encrypted SQLite credential storage", Args: cobra.NoArgs}
	cmd.AddCommand(
		&cobra.Command{
			Use: "status", Short: "Inspect credential authority and migration readiness without changing it",
			Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				root := config.RootPath()
				diagnostic, err := application.DiagnoseStagedCredentialRegistry(cmd.Context(), root)
				if err != nil {
					return err
				}
				fields := []presentation.Field{
					{Label: "root", Value: root},
					{Label: "registry present", Value: diagnostic.Present},
					{Label: "SQLite active", Value: diagnostic.Active},
					{Label: "recovery required", Value: diagnostic.RecoveryRequired},
					{Label: "accounts", Value: diagnostic.Accounts},
					{Label: "revisions", Value: diagnostic.Revisions},
				}
				if diagnostic.Reason != "" {
					fields = append(fields, presentation.Field{Label: "reason", Value: diagnostic.Reason})
				}
				if diagnostic.Present && !diagnostic.Active && !diagnostic.RecoveryRequired {
					ready, err := secretinventory.CheckSQLiteCutoverReadiness(cmd.Context(), root)
					if err != nil {
						fields = append(fields, presentation.Field{Label: "cutover ready", Value: false}, presentation.Field{Label: "readiness error", Value: err.Error()})
					} else {
						fields = append(fields, presentation.Field{Label: "cutover ready", Value: ready.Ready}, presentation.Field{Label: "verified records", Value: ready.VerifiedRecords})
					}
				}
				presenter := commandPresenter(cmd)
				presenter.Section("Encrypted SQLite credentials")
				presenter.Fields(fields...)
				return nil
			},
		},
		configSQLiteStageCommand(verifyDrain),
		configSQLiteActivateCommand(verifyDrain),
		configSQLiteSnapshotCommand(),
		&cobra.Command{
			Use: "verify", Short: "Verify committed SQLite credential authority and integrity",
			Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				root := config.RootPath()
				if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
					return fmt.Errorf("SQLite credential authority not healthy: %w", err)
				}
				renderMutationSuccess(cmd, "SQLite credential authority verified",
					presentation.Field{Label: "root", Value: root})
				return nil
			},
		},
	)
	return cmd
}

func configSQLiteStageCommand(verifyDrain func(context.Context, string) error) *cobra.Command {
	var confirmRoot string
	var drained bool
	cmd := &cobra.Command{
		Use: "stage", Short: "Back up released ciphertext and stage verified encrypted SQLite records",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			root, err := requireSQLiteOperatorConfirmation(cmd, confirmRoot, drained)
			if err != nil {
				return err
			}
			if err := verifyDrain(cmd.Context(), root); err != nil {
				return fmt.Errorf("SQLite staging refused: %w", err)
			}
			result, err := secretinventory.StageEncryptedSQLite(cmd.Context(), root)
			if err != nil {
				return err
			}
			ready, err := secretinventory.CheckSQLiteCutoverReadiness(cmd.Context(), root)
			if err != nil || !ready.Ready {
				return fmt.Errorf("SQLite staging could not be verified: %w", errors.Join(err, secretstore.ErrRegistryRecoveryRequired))
			}
			snapshot, err := backupSQLiteOperatorRegistry(cmd.Context(), root)
			if err != nil {
				return fmt.Errorf("SQLite staging requires a verified encrypted registry snapshot: %w", err)
			}
			tracepkg.Emit(cmd.Context(), "CONFIG", "config.sqlite.stage.completed", "Encrypted credential migration staged", tracepkg.Int("verified_records", ready.VerifiedRecords))
			renderMutationSuccess(cmd, "Encrypted SQLite staging verified; file credentials remain authoritative",
				presentation.Field{Label: "root", Value: root},
				presentation.Field{Label: "source backup", Value: result.BackupPath},
				presentation.Field{Label: "SQLite snapshot", Value: snapshot},
				presentation.Field{Label: "source files", Value: result.SourceFiles},
				presentation.Field{Label: "verified", Value: ready.VerifiedRecords})
			return nil
		},
	}
	cmd.Flags().StringVar(&confirmRoot, "confirm-root", "", "repeat the exact --config-dir path to confirm credential root")
	cmd.Flags().BoolVar(&drained, "confirm-drained", false, "attest that all old and external credential writers are stopped")
	return cmd
}

func configSQLiteActivateCommand(verifyDrain func(context.Context, string) error) *cobra.Command {
	var confirmRoot string
	var drained, backupPreserved bool
	cmd := &cobra.Command{
		Use: "activate", Short: "Commit verified SQLite authority after an offline operator maintenance window",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			root, err := requireSQLiteOperatorConfirmation(cmd, confirmRoot, drained)
			if err != nil {
				return err
			}
			if !backupPreserved {
				return errors.New("activation requires --confirm-backup-preserved: retain a verified source backup and the original master key independently before cutover")
			}
			if err := verifyDrain(cmd.Context(), root); err != nil {
				return fmt.Errorf("SQLite activation refused: %w", err)
			}
			ready, err := secretinventory.CheckSQLiteCutoverReadiness(cmd.Context(), root)
			if err != nil {
				return fmt.Errorf("SQLite activation readiness failed: %w", err)
			}
			if !ready.Ready {
				return errors.New("SQLite activation readiness not verified")
			}
			precommitSnapshot, err := backupSQLiteOperatorRegistry(cmd.Context(), root)
			if err != nil {
				return fmt.Errorf("SQLite activation requires a verified pre-commit encrypted registry snapshot: %w", err)
			}
			result, err := secretinventory.ActivateEncryptedSQLite(cmd.Context(), root, func(ctx context.Context) error {
				return verifyDrain(ctx, root)
			})
			if err != nil {
				return fmt.Errorf("SQLite activation interrupted; preserve all backend markers and use the documented recovery procedure: %w", err)
			}
			if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
				return fmt.Errorf("SQLite activated but post-cutover verification failed; do not downgrade to file credentials: %w", err)
			}
			tracepkg.Emit(cmd.Context(), "CONFIG", "config.sqlite.activate.completed", "SQLite credential authority activated", tracepkg.Int("verified_records", result.VerifiedRecords))
			activeSnapshot, err := backupSQLiteOperatorRegistry(cmd.Context(), root)
			if err != nil {
				return fmt.Errorf("SQLite activation committed but active snapshot failed; preserve authority markers, source backups and key, never downgrade to file credentials: %w", err)
			}
			renderMutationSuccess(cmd, "Encrypted SQLite is now the credential authority",
				presentation.Field{Label: "root", Value: root},
				presentation.Field{Label: "pre-commit SQLite snapshot", Value: precommitSnapshot},
				presentation.Field{Label: "active SQLite snapshot", Value: activeSnapshot},
				presentation.Field{Label: "verified records", Value: result.VerifiedRecords})
			return nil
		},
	}
	cmd.Flags().StringVar(&confirmRoot, "confirm-root", "", "repeat the exact --config-dir path to confirm credential root")
	cmd.Flags().BoolVar(&drained, "confirm-drained", false, "attest that all old and external credential writers are stopped")
	cmd.Flags().BoolVar(&backupPreserved, "confirm-backup-preserved", false, "attest that the verified encrypted source backup and matching key have been preserved")
	return cmd
}

func configSQLiteSnapshotCommand() *cobra.Command {
	var confirmRoot string
	cmd := &cobra.Command{
		Use: "snapshot", Short: "Back up verified active SQLite credentials without changing authority",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			root, err := requireSQLiteOperatorRoot(cmd, confirmRoot)
			if err != nil {
				return err
			}
			if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
				return fmt.Errorf("active SQLite authority must verify before snapshot: %w", err)
			}
			snapshot, err := backupSQLiteOperatorRegistry(cmd.Context(), root)
			if err != nil {
				return fmt.Errorf("encrypted SQLite backup failed: %w", err)
			}
			tracepkg.Emit(cmd.Context(), "CONFIG", "config.sqlite.snapshot.completed", "Active SQLite credentials backed up")
			renderMutationSuccess(cmd, "Encrypted active SQLite snapshot verified",
				presentation.Field{Label: "root", Value: root},
				presentation.Field{Label: "SQLite snapshot", Value: snapshot})
			return nil
		},
	}
	cmd.Flags().StringVar(&confirmRoot, "confirm-root", "", "repeat the exact --config-dir path to confirm credential root")
	return cmd
}

func backupSQLiteOperatorRegistry(ctx context.Context, root string) (string, error) {
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		return "", err
	}
	path, backupErr := registry.BackupEncryptedSnapshot(ctx)
	if closeErr := registry.Close(); closeErr != nil {
		backupErr = errors.Join(backupErr, closeErr)
	}
	if backupErr != nil {
		return "", backupErr
	}
	return path, nil
}

func requireSQLiteOperatorConfirmation(cmd *cobra.Command, confirmRoot string, drained bool) (string, error) {
	root, err := requireSQLiteOperatorRoot(cmd, confirmRoot)
	if err != nil {
		return "", err
	}
	if !drained {
		return "", errors.New("SQLite credential mutation requires --confirm-drained after stopping all external and older credential clients")
	}
	return root, nil
}

func requireSQLiteOperatorRoot(cmd *cobra.Command, confirmRoot string) (string, error) {
	flag := cmd.Root().PersistentFlags()
	if !flag.Changed("config-dir") {
		return "", errors.New("SQLite credential mutation requires an explicit --config-dir; environment and default roots are not accepted")
	}
	root := config.RootPath()
	if confirmRoot == "" || confirmRoot != root {
		return "", errors.New("--confirm-root must exactly match the resolved --config-dir root")
	}
	return root, nil
}

func verifySQLiteRuntimeDrained(ctx context.Context, root string) error {
	if ctx == nil {
		return errors.New("runtime drain check requires a context")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// A stale control file is intentionally not silently ignored: only the
	// operator can verify that a runtime died before cleaning its state.
	if _, err := os.Lstat(runtimecontrol.PathAt(root)); err == nil {
		return errors.New("runtime control state still exists; stop and verify the runtime before cutover")
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("runtime control state cannot be inspected: %w", err)
	}
	manager := managed.NewManager()
	for _, scope := range []managed.Scope{managed.ScopeUser, managed.ScopeSystem} {
		if scope == managed.ScopeSystem && runtime.GOOS == "windows" {
			continue
		}
		account, err := managed.InvokingAccount(scope)
		if err != nil {
			return fmt.Errorf("resolve %s service account: %w", scope, err)
		}
		spec, err := managed.NewSpec(root, os.Args[0], scope, account)
		if err != nil {
			return fmt.Errorf("resolve %s managed runtime: %w", scope, err)
		}
		status, err := manager.Status(spec)
		if err := requireSQLiteManagedRuntimeStopped(scope, status, err); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func requireSQLiteManagedRuntimeStopped(scope managed.Scope, status managed.Status, statusErr error) error {
	if statusErr != nil {
		return fmt.Errorf("cannot verify %s managed runtime is stopped: %w", scope, statusErr)
	}
	if status.Running || status.PID != 0 || (status.Installed && status.RuntimeStateUnknown) {
		return fmt.Errorf("%s managed runtime may still be running; stop it before cutover", scope)
	}
	return nil
}
