package application

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
)

type ConfigListInput struct {
	Prefix         string
	Query          string
	IncludeCatalog bool
	Offset         int
	Limit          int
}

type ConfigGetInput struct {
	Key    string
	Reveal bool
	Why    bool
}

type ConfigSetInput struct {
	Action        string
	Key           string
	Value         string
	Changes       []SettingChange
	SecretSource  string
	ExpectedValue string
	CheckExpected bool
}

type ConfigExportDocument struct {
	FileName string
	Data     []byte
}

func BindSettingOperations(dispatcher *Dispatcher, service *SettingService) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	if service == nil {
		service = NewSettingService()
	}
	bindings := []struct {
		id      capability.ID
		handler OperationHandler
	}{
		{capability.ConfigExport, func(ctx context.Context, _ any) (any, error) {
			file, err := os.CreateTemp("", "codemcp-config-*.json")
			if err != nil {
				return nil, err
			}
			path := file.Name()
			if err := file.Close(); err != nil {
				_ = os.Remove(path)
				return nil, err
			}
			defer os.Remove(path)
			if _, err := ExportConfigContext(ctx, path, true); err != nil {
				return nil, err
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return nil, err
			}
			return ConfigExportDocument{FileName: filepath.Base(path), Data: data}, nil
		}},
		{capability.ConfigMigrate, func(ctx context.Context, _ any) (any, error) {
			if err := MigrateLegacySecretsContext(ctx); err != nil {
				return nil, err
			}
			return map[string]bool{"migrated": true}, nil
		}},
		{capability.ConfigMigrateSecrets, func(ctx context.Context, _ any) (any, error) {
			count, err := MigrateSecretEnvelopesContext(ctx)
			if err != nil {
				return nil, err
			}
			return map[string]int{"migrated_files": count}, nil
		}},
		{capability.ConfigList, typedOperation[ConfigListInput](capability.ConfigList, func(ctx context.Context, input ConfigListInput) (any, error) {
			if input.Offset < 0 || input.Limit < 0 ||
				(OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop && (input.Limit < 1 || input.Limit > 8)) {
				return nil, operationError(capability.ConfigList, ErrorInvalidArgument, errors.New("Desktop config inventory requires bounded nonnegative pagination"))
			}
			items, err := service.List(ctx, input.Prefix)
			if input.IncludeCatalog {
				items, err = service.ListCatalog(ctx, input.Prefix)
			}
			if err != nil {
				return nil, err
			}
			query := strings.ToLower(strings.TrimSpace(input.Query))
			if query != "" {
				filtered := make([]SettingResult, 0, len(items))
				for _, item := range items {
					haystack := strings.ToLower(strings.Join([]string{item.Spec.Key, item.Spec.Label, item.Spec.Description, item.Spec.Domain, item.Spec.ApplicationOwner}, "\n"))
					if strings.Contains(haystack, query) {
						filtered = append(filtered, item)
					}
				}
				items = filtered
			}
			if input.Limit == 0 {
				return items, nil
			}
			if input.Offset >= len(items) {
				return []SettingResult{}, nil
			}
			end := input.Offset + input.Limit
			if end > len(items) {
				end = len(items)
			}
			return items[input.Offset:end], nil
		})},
		{capability.ConfigGet, typedOperation[ConfigGetInput](capability.ConfigGet, func(ctx context.Context, input ConfigGetInput) (any, error) {
			if OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop && input.Reveal {
				return nil, operationError(capability.ConfigGet, ErrorUnsupported, errors.New("Desktop generic configuration reads cannot reveal credentials"))
			}
			if input.Reveal {
				return service.Reveal(ctx, input.Key)
			}
			if input.Why {
				return service.Why(ctx, input.Key)
			}
			return service.Present(ctx, input.Key)
		})},
		{capability.ConfigSet, typedOperation[ConfigSetInput](capability.ConfigSet, func(ctx context.Context, input ConfigSetInput) (any, error) {
			if OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop {
				if input.Key != "integrations.codegraph.enabled" ||
					(strings.TrimSpace(input.Action) != "" && !strings.EqualFold(strings.TrimSpace(input.Action), "set")) ||
					!input.CheckExpected || input.SecretSource != "" || len(input.Changes) != 0 ||
					(input.Value != "true" && input.Value != "false") ||
					(input.ExpectedValue != "true" && input.ExpectedValue != "false") {
					return nil, operationError(capability.ConfigSet, ErrorUnsupported, errors.New("Desktop generic configuration mutations are restricted to confirmed CodeGraph boolean changes"))
				}
				return service.compareAndSet(ctx, input.Key, input.ExpectedValue, input.Value)
			}
			if input.CheckExpected {
				current, err := service.Present(ctx, input.Key)
				if err != nil {
					return nil, err
				}
				if current.Value != input.ExpectedValue {
					return nil, staleOperationError(capability.ConfigSet, errors.New("setting changed since this view was rendered"))
				}
			}
			switch strings.ToLower(strings.TrimSpace(input.Action)) {
			case "", "set":
				return service.SetWithOptions(ctx, input.Key, input.Value, SettingSetOptions{SecretSource: input.SecretSource})
			case "unset":
				return service.Unset(ctx, input.Key)
			case "apply":
				return service.Apply(ctx, input.Changes)
			case "rotate":
				return service.Rotate(ctx, input.Key)
			case "verify":
				return service.Verify(ctx, input.Key)
			default:
				return nil, operationError(capability.ConfigSet, ErrorInvalidArgument, errors.New("unsupported canonical setting action"))
			}
		})},
	}
	for _, binding := range bindings {
		if err := dispatcher.Register(binding.id, binding.handler); err != nil {
			return err
		}
	}
	return nil
}
