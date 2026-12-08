package application

import (
	"context"
	"errors"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
)

const (
	desktopConfigMutationMaxChanges = 32
	desktopConfigMutationMaxValue   = 16 * 1024
)

// DesktopConfigMutationInput is the typed, native-only protected configuration
// mutation. Generic Desktop JSON can never construct this Go type: the generic
// dispatcher always hands the config.set handler a json.RawMessage.
type DesktopConfigMutationInput struct {
	Operation        string          `json:"operation"`
	Action           string          `json:"action,omitempty"`
	Key              string          `json:"key,omitempty"`
	Value            string          `json:"value,omitempty"`
	Changes          []SettingChange `json:"changes,omitempty"`
	ExpectedRevision *int64          `json:"expected_revision,omitempty"`
}

// DesktopConfigMutationResult is allowlisted and never carries Config.
// GeneratedSecret exists only for the trusted native process, which must strip
// it before replying to the WebView.
type DesktopConfigMutationResult struct {
	Operation          string                     `json:"operation"`
	Action             string                     `json:"action"`
	Settings           []desktopConfigSettingView `json:"settings"`
	Revision           *int64                     `json:"revision,omitempty"`
	RuntimeReloaded    bool                       `json:"runtime_reloaded"`
	RuntimeSyncPending bool                       `json:"runtime_sync_pending"`
	GeneratedSecret    string                     `json:"generated_secret,omitempty"`
}

func desktopConfigMutationError(code ErrorCode, message string) error {
	return operationError(capability.ConfigSet, code, errors.New(message))
}

// normalize validates shape and FieldSpec authority without touching state.
func (input DesktopConfigMutationInput) normalize() (action string, changes []SettingChange, err error) {
	switch input.Operation {
	case string(capability.ConfigSet):
		if len(input.Changes) != 0 || strings.TrimSpace(input.Key) == "" {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "config.set requires exactly one key and no change list")
		}
		action = strings.ToLower(strings.TrimSpace(input.Action))
		if action == "" {
			action = "set"
		}
		switch action {
		case "set", "unset", "rotate", "verify":
		default:
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "unsupported desktop configuration action")
		}
		if action != "set" && input.Value != "" {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "only set accepts a value")
		}
		if action == "set" || action == "unset" {
			changes = []SettingChange{{Key: input.Key, Value: input.Value, Unset: action == "unset"}}
		}
	case string(capability.ConfigPatch):
		if input.Key != "" || input.Value != "" || len(input.Changes) == 0 || len(input.Changes) > desktopConfigMutationMaxChanges {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "config.patch requires a bounded change list and no single key or value")
		}
		action = strings.ToLower(strings.TrimSpace(input.Action))
		if action != "" && action != "set" {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "config.patch applies a change list")
		}
		action = "set"
		changes = append([]SettingChange(nil), input.Changes...)
	default:
		return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "unsupported desktop configuration operation")
	}
	keys := make([]string, 0, len(changes)+1)
	for _, change := range changes {
		if len(change.Value) > desktopConfigMutationMaxValue {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "configuration value exceeds the supported limit")
		}
		keys = append(keys, change.Key)
	}
	if len(changes) == 0 {
		keys = append(keys, input.Key)
	}
	for _, key := range keys {
		spec, _, resolveErr := resolveSetting(config.CanonicalFieldKey(key))
		if resolveErr != nil {
			return "", nil, desktopConfigMutationError(ErrorInvalidArgument, "unsupported configuration key")
		}
		if spec.InternalOnly || spec.Derived || spec.Virtual {
			return "", nil, desktopConfigMutationError(ErrorUnsupported, "configuration key is not writable from Desktop")
		}
		switch action {
		case "rotate":
			if !spec.Rotatable {
				return "", nil, desktopConfigMutationError(ErrorUnsupported, "configuration key is not rotatable")
			}
		case "verify":
			if !spec.Verifiable {
				return "", nil, desktopConfigMutationError(ErrorUnsupported, "configuration key is not verifiable")
			}
		default:
			if !spec.Writable {
				return "", nil, desktopConfigMutationError(ErrorUnsupported, "configuration key is not writable from Desktop")
			}
		}
	}
	return action, changes, nil
}

func settingChangesJSONOwned(resolved []resolvedSettingChange) (bool, error) {
	if owned, err := llmSettingChanges(resolved); err != nil || owned {
		return false, err
	}
	if _, _, dynamic, err := settingDynamicTransaction(resolved); err != nil || dynamic {
		return false, err
	}
	if _, owned, err := typeSafeSecretSettingChange(resolved); err != nil || owned {
		return false, err
	}
	if _, owned, err := telegramSecretSettingChange(resolved); err != nil || owned {
		return false, err
	}
	return true, nil
}

func (s *SettingService) executeDesktopConfigMutation(ctx context.Context, input DesktopConfigMutationInput) (any, error) {
	action, changes, err := input.normalize()
	if err != nil {
		return nil, err
	}
	result := DesktopConfigMutationResult{Operation: input.Operation, Action: action, Settings: []desktopConfigSettingView{}}
	switch action {
	case "rotate":
		rotated, err := s.Rotate(ctx, input.Key)
		if err != nil {
			return nil, err
		}
		result.GeneratedSecret = rotated.Value
		rotated.Value = ""
		result.Settings = append(result.Settings, desktopConfigSettingProjection(rotated))
		result.RuntimeSyncPending = rotated.RuntimeSyncPending
		return result, nil
	case "verify":
		verified, err := s.Verify(ctx, input.Key)
		if err != nil {
			return nil, err
		}
		result.Settings = append(result.Settings, desktopConfigSettingProjection(verified))
		return result, nil
	}
	resolved, err := resolveSettingChanges(changes)
	if err != nil {
		return nil, desktopConfigMutationError(ErrorInvalidArgument, "configuration change rejected: "+err.Error())
	}
	static, err := settingChangesJSONOwned(resolved)
	if err != nil {
		return nil, desktopConfigMutationError(ErrorInvalidArgument, "configuration change rejected: "+err.Error())
	}
	var applied SettingApplyResult
	if static {
		if input.ExpectedRevision == nil || *input.ExpectedRevision < 0 {
			return nil, desktopConfigMutationError(ErrorInvalidArgument, "expected_revision is required for config.json settings")
		}
		revised, err := s.ApplyAtRevision(ctx, *input.ExpectedRevision, changes)
		if errors.Is(err, config.ErrConfigRevisionConflict) {
			return nil, staleOperationError(capability.ConfigSet, err)
		}
		if err != nil {
			return nil, err
		}
		applied = revised.SettingApplyResult
		revision := revised.Revision
		result.Revision = &revision
	} else {
		// Provider, upstream and credential stores own their own revision
		// authority; config.json's revision is never attributed to them.
		applied, err = s.Apply(ctx, changes)
		if err != nil {
			return nil, err
		}
	}
	for _, item := range applied.Results {
		result.RuntimeSyncPending = result.RuntimeSyncPending || item.RuntimeSyncPending
		result.Settings = append(result.Settings, desktopConfigSettingProjection(item))
	}
	result.RuntimeReloaded = applied.RuntimeReloaded
	return result, nil
}

func desktopConfigSettingProjection(item SettingResult) desktopConfigSettingView {
	spec := item.Spec
	value := item.Value
	if spec.Secret || spec.Sensitive {
		value = config.RedactedValue
	} else if strings.ContainsAny(value, "/\\") || len(value) > 512 {
		value = "<withheld>"
	}
	return desktopConfigSettingView{Key: spec.Key, Label: spec.Label, Kind: string(spec.Kind), Value: value,
		Secret: spec.Secret || spec.Sensitive, Configured: item.Configured != nil && *item.Configured}
}
