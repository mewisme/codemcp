package application

import (
	"context"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/config"
)

// RevisionedSettingApplyResult includes the config.json generation committed
// by one atomic typed setting mutation. The revision is suitable as the
// expected generation for a subsequent optimistic update.
type RevisionedSettingApplyResult struct {
	SettingApplyResult
	Revision int64
}

// ApplyAtRevision performs typed, JSON-owned setting changes against an
// expected persisted generation. It shares the canonical inter-process lock
// with ordinary CLI/Desktop updates and destructive root lifecycle operations.
// Other independent configuration stores require their own revision authority.
func (s *SettingService) ApplyAtRevision(ctx context.Context, expected int64, changes []SettingChange) (RevisionedSettingApplyResult, error) {
	if s == nil || expected < 0 || len(changes) == 0 {
		return RevisionedSettingApplyResult{}, errors.New("setting service, nonnegative revision and at least one change are required")
	}
	ctx = settingContext(ctx)
	resolved, err := resolveSettingChanges(changes)
	if err != nil {
		return RevisionedSettingApplyResult{}, err
	}
	if len(resolved) == 0 {
		return RevisionedSettingApplyResult{}, errors.New("at least one resolved setting change is required")
	}
	if owned, err := llmSettingChanges(resolved); err != nil {
		return RevisionedSettingApplyResult{}, err
	} else if owned {
		return RevisionedSettingApplyResult{}, errors.New("LLM settings have a separate revision authority")
	}
	if _, _, dynamic, err := settingDynamicTransaction(resolved); err != nil {
		return RevisionedSettingApplyResult{}, err
	} else if dynamic {
		return RevisionedSettingApplyResult{}, errors.New("dynamic setting resources have a separate revision authority")
	}
	if _, owned, err := typeSafeSecretSettingChange(resolved); err != nil {
		return RevisionedSettingApplyResult{}, err
	} else if owned {
		return RevisionedSettingApplyResult{}, errors.New("type-safe credential mutations require the credential-store authority")
	}
	if _, owned, err := telegramSecretSettingChange(resolved); err != nil {
		return RevisionedSettingApplyResult{}, err
	} else if owned {
		return RevisionedSettingApplyResult{}, errors.New("telegram credential mutations require the credential-store authority")
	}
	var result RevisionedSettingApplyResult
	err = withStaticSettingTransaction(func() error {
		current, err := config.Revision()
		if err != nil {
			return err
		}
		if current != expected {
			return config.ErrConfigRevisionConflict
		}
		// Legacy load can persist a schema migration. The caller must
		// reread that generation instead of applying a pre-migration patch.
		if _, err := config.Load(); err != nil {
			return err
		}
		afterLoad, err := config.Revision()
		if err != nil {
			return err
		}
		if afterLoad != expected {
			return config.ErrConfigRevisionConflict
		}
		result.SettingApplyResult, err = s.applyStaticSettingChanges(ctx, resolved, changes)
		if err != nil {
			return err
		}
		result.Revision, err = config.Revision()
		if err != nil {
			return err
		}
		if result.Revision == expected {
			// A successful no-op CAS must still consume its generation.
			if err := config.SaveAtWithTunnelCredentialMutations(config.RootPath(), result.Config, config.TunnelCredentialMutations{
				RuntimeKey: config.TunnelCredentialMutation{Operation: config.TunnelCredentialKeep},
				AdminKey:   config.TunnelCredentialMutation{Operation: config.TunnelCredentialKeep},
			}); err != nil {
				return err
			}
			result.Revision, err = config.Revision()
			if err != nil {
				return err
			}
		}
		if result.Revision != expected+1 {
			return fmt.Errorf("configuration generation advanced unexpectedly: expected %d, got %d", expected, result.Revision)
		}
		return nil
	})
	return result, err
}
