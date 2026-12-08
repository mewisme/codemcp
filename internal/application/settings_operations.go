package application

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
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
	Action           string
	Key              string
	Value            string
	Changes          []SettingChange
	SecretSource     string
	ExpectedValue    string
	CheckExpected    bool
	ExpectedRevision int64
	CheckRevision    bool
}

type desktopConfigSourceView struct {
	Exists   bool   `json:"exists"`
	Format   string `json:"format"`
	File     string `json:"file"`
	Revision int64  `json:"revision"`
}

type desktopConfigSettingView struct {
	Key        string `json:"key"`
	Label      string `json:"label"`
	Kind       string `json:"kind"`
	Value      string `json:"value"`
	Secret     bool   `json:"secret"`
	Configured bool   `json:"configured"`
}

const desktopConfigSnapshotLimit = 48 * 1024

func desktopConfigSnapshot(ctx context.Context, settings *SettingService) ([]desktopConfigSettingView, error) {
	items, err := settings.List(ctx, "")
	if err != nil {
		return nil, err
	}
	rows := make([]desktopConfigSettingView, 0, len(items))
	budget := 0
	for _, item := range items {
		spec := item.Spec
		if spec.InternalOnly || !spec.Readable && !spec.Secret {
			continue
		}
		row := desktopConfigSettingProjection(item)
		budget += len(row.Key) + len(row.Label) + len(row.Kind) + len(row.Value) + 112
		if budget > desktopConfigSnapshotLimit {
			return nil, operationError(capability.ConfigSnapshotRead, ErrorUnsupported, errors.New("safe configuration projection exceeds desktop size limit"))
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func desktopConfigSource(ctx context.Context) (desktopConfigSourceView, error) {
	source, err := ConfigSource(ctx)
	if err != nil {
		return desktopConfigSourceView{}, err
	}
	revision, err := config.Revision()
	if err != nil {
		return desktopConfigSourceView{}, err
	}
	return desktopConfigSourceView{Exists: source.Exists, Format: string(source.Format), File: filepath.Base(source.Path), Revision: revision}, nil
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
				return nil, operationError(capability.ConfigList, ErrorInvalidArgument, errors.New("desktop config inventory requires bounded nonnegative pagination"))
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
				return nil, operationError(capability.ConfigGet, ErrorUnsupported, errors.New("desktop generic configuration reads cannot reveal credentials"))
			}
			if input.Reveal {
				return service.Reveal(ctx, input.Key)
			}
			if input.Why {
				return service.Why(ctx, input.Key)
			}
			return service.Present(ctx, input.Key)
		})},
		{capability.ConfigSet, desktopProtectedConfigMutation(service, typedOperation[ConfigSetInput](capability.ConfigSet, func(ctx context.Context, input ConfigSetInput) (any, error) {
			if OperationInterfaceFromContext(ctx) == OperationInterfaceDesktop {
				if input.Key != "integrations.codegraph.enabled" ||
					(strings.TrimSpace(input.Action) != "" && !strings.EqualFold(strings.TrimSpace(input.Action), "set")) ||
					!input.CheckExpected || input.CheckRevision || input.SecretSource != "" || len(input.Changes) != 0 ||
					(input.Value != "true" && input.Value != "false") ||
					(input.ExpectedValue != "true" && input.ExpectedValue != "false") {
					return nil, operationError(capability.ConfigSet, ErrorUnsupported, errors.New("desktop generic configuration mutations are restricted to confirmed CodeGraph boolean changes"))
				}
				return service.compareAndSet(ctx, input.Key, input.ExpectedValue, input.Value)
			}
			if input.CheckRevision {
				if input.CheckExpected || input.SecretSource != "" {
					return nil, operationError(capability.ConfigSet, ErrorInvalidArgument, errors.New("revision CAS cannot combine with an independent field comparison or secret file source"))
				}
				var changes []SettingChange
				switch strings.ToLower(strings.TrimSpace(input.Action)) {
				case "", "set":
					changes = []SettingChange{{Key: input.Key, Value: input.Value}}
				case "unset":
					changes = []SettingChange{{Key: input.Key, Unset: true}}
				case "apply":
					changes = input.Changes
				default:
					return nil, operationError(capability.ConfigSet, ErrorInvalidArgument, errors.New("revision CAS supports only set, unset or apply"))
				}
				result, err := service.ApplyAtRevision(ctx, input.ExpectedRevision, changes)
				if errors.Is(err, config.ErrConfigRevisionConflict) {
					return nil, staleOperationError(capability.ConfigSet, err)
				}
				return result, err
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
		}))},
	}
	for _, binding := range bindings {
		if err := dispatcher.Register(binding.id, binding.handler); err != nil {
			return err
		}
	}
	return nil
}

// desktopProtectedConfigMutation routes the Go-only DesktopConfigMutationInput
// to the typed protected path and every other input to the generic handler.
func desktopProtectedConfigMutation(service *SettingService, generic OperationHandler) OperationHandler {
	return func(ctx context.Context, raw any) (any, error) {
		if mutation, ok := raw.(DesktopConfigMutationInput); ok {
			if OperationInterfaceFromContext(ctx) != OperationInterfaceDesktop {
				return nil, operationError(capability.ConfigSet, ErrorUnsupported, errors.New("protected configuration mutation is Desktop-only"))
			}
			return service.executeDesktopConfigMutation(ctx, mutation)
		}
		return generic(ctx, raw)
	}
}
