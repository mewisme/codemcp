package application

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type TelegramAuthorizationOptions struct {
	ReloadRuntime bool
}

type TelegramSetupInput struct {
	Token  string `json:"token"`
	UserID int64  `json:"user_id"`
}

type TelegramSetupResult struct {
	Token           SettingResult `json:"token"`
	Enabled         bool          `json:"enabled"`
	AuthorizedUsers []int64       `json:"authorized_users"`
}

func BindTelegramOperations(dispatcher *Dispatcher) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	return dispatcher.Register(capability.TelegramSetup, typedOperation[TelegramSetupInput](capability.TelegramSetup, func(ctx context.Context, input TelegramSetupInput) (any, error) {
		return SetupTelegram(ctx, input)
	}))
}

func SetupTelegram(ctx context.Context, input TelegramSetupInput) (TelegramSetupResult, error) {
	if input.UserID <= 0 {
		return TelegramSetupResult{}, errors.New("telegram authorized user ID must be positive")
	}
	token := strings.TrimSpace(input.Token)
	if token == "" {
		return TelegramSetupResult{}, errors.New("telegram bot token is required")
	}
	previousConfigured, err := telegramTokenConfigured()
	if err != nil {
		return TelegramSetupResult{}, err
	}
	previousToken := ""
	if previousConfigured {
		previousToken, err = readTelegramToken()
		if err != nil {
			return TelegramSetupResult{}, err
		}
	}
	settings := NewSettingService()
	presented, err := settings.SetWithOptions(ctx, "telegram.token", token, SettingSetOptions{SecretSource: "browser-protected-input"})
	if err != nil {
		return TelegramSetupResult{}, err
	}
	cfg, err := SetTelegramAuthorizedUser(ctx, input.UserID, true, TelegramAuthorizationOptions{ReloadRuntime: true})
	if err != nil {
		var restoreErr error
		if previousConfigured {
			_, restoreErr = settings.SetWithOptions(ctx, "telegram.token", previousToken, SettingSetOptions{SecretSource: "telegram-setup-rollback"})
		} else {
			_, restoreErr = settings.Unset(ctx, "telegram.token")
		}
		if restoreErr != nil {
			return TelegramSetupResult{}, errors.Join(err, fmt.Errorf("restore Telegram credential: %w", restoreErr), ErrConfigReconciliationRequired)
		}
		return TelegramSetupResult{}, errors.Join(err, ErrConfigMutationRolledBack)
	}
	return TelegramSetupResult{
		Token: presented, Enabled: cfg.Telegram.Enabled,
		AuthorizedUsers: append([]int64(nil), cfg.Telegram.AllowedUserIDs...),
	}, nil
}

func SetTelegramAuthorizedUser(ctx context.Context, userID int64, authorized bool, options TelegramAuthorizationOptions) (result config.Config, resultErr error) {
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "TELEGRAM", "telegram.authorization.set", "Updating Telegram authorization", tracepkg.Int64("user_id", userID), tracepkg.Bool("authorized", authorized), tracepkg.Bool("reload_runtime", options.ReloadRuntime))
	defer func() {
		if resultErr != nil {
			span.FailMessage("Telegram authorization update failed", resultErr)
			return
		}
		span.EndMessage("Telegram authorization updated", tracepkg.Bool("enabled", result.Telegram.Enabled), tracepkg.Int("authorized_users", len(result.Telegram.AllowedUserIDs)))
	}()
	if userID <= 0 {
		return config.Config{}, errors.New("telegram authorized user ID must be positive")
	}
	err := withStaticSettingTransaction(func() error {
		previous, err := LoadConfig(ctx)
		if err != nil {
			return err
		}
		next := previous
		ids := append([]int64(nil), previous.Telegram.AllowedUserIDs...)
		if authorized {
			if !slices.Contains(ids, userID) {
				ids = append(ids, userID)
				slices.Sort(ids)
			}
			next.Telegram.Enabled = true
		} else {
			ids = slices.DeleteFunc(ids, func(id int64) bool { return id == userID })
			if len(ids) == 0 {
				next.Telegram.Enabled = false
			}
		}
		next.Telegram.AllowedUserIDs = ids
		if err := config.Validate(next); err != nil {
			return err
		}
		if options.ReloadRuntime {
			if _, _, err := saveConfigMutation(ctx, previous, next); err != nil {
				return err
			}
		} else if err := config.Save(next); err != nil {
			return err
		}
		result = next
		return nil
	})
	return result, err
}
