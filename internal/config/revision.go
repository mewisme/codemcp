package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
)

const configGenerationField = "_cm_generation"

// ErrConfigRevisionConflict means a proposed config patch was based on an old
// persisted generation. The caller must reload and explicitly reconcile.
var ErrConfigRevisionConflict = errors.New("configuration revision changed; reload before applying the patch")

// parseConfigGeneration treats released JSON without a generation as revision
// zero. Once introduced, a generation must be an unambiguous positive integer.
func parseConfigGeneration(data []byte) (int64, error) {
	if err := requireConfigJSONObject("config.json", data); err != nil {
		return 0, err
	}
	raw, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return 0, fmt.Errorf("decode configuration generation: %w", err)
	}
	object, ok := raw.(map[string]any)
	if !ok {
		return 0, errors.New("configuration generation requires a JSON object")
	}
	value, exists := object[configGenerationField]
	if !exists {
		return 0, nil
	}
	generation, ok := value.(int64)
	if !ok || generation < 1 {
		return 0, errors.New("invalid configuration generation; explicit recovery required")
	}
	return generation, nil
}

// RevisionAt returns the durable JSON generation for the configured root.
// A legacy config.json without a generation has revision zero. A missing
// initialized file or inconsistent root state must never become an implicit
// request to replace the configuration.
func RevisionAt(root string) (int64, error) {
	root = filepath.Clean(strings.TrimSpace(root))
	if root == "." || root == "" {
		return 0, errors.New("config root is required")
	}
	configPath := configformat.StructuredPath(root, "config")
	tunnelPath := configformat.StructuredPath(root, "tunnel")
	if err := rejectOrphanedConfigSave(configPath, tunnelPath); err != nil {
		return 0, err
	}
	data, _, err := readConfigFile(configPath)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return parseConfigGeneration(data)
}

func Revision() (int64, error) { return RevisionAt(RootPath()) }

// LoadWithRevision returns a stable pair of JSON config and generation without
// waiting on the writer lock. This avoids deadlocking runtime reload requests
// made while a CLI mutation holds that lock. Any intervening committed write
// changes generation, forcing a retry instead of labeling an old snapshot as
// the new revision.
func LoadWithRevision() (Config, int64, error) {
	return loadStableConfigRevision(Load)
}

func LoadRuntimeWithRevision() (Config, int64, error) {
	return loadStableConfigRevision(LoadRuntime)
}

func loadStableConfigRevision(load func() (Config, error)) (Config, int64, error) {
	const maxAttempts = 5
	for attempt := 0; attempt < maxAttempts; attempt++ {
		before, err := Revision()
		if err != nil {
			return Config{}, 0, err
		}
		cfg, err := load()
		if err != nil {
			return Config{}, 0, err
		}
		after, err := Revision()
		if err != nil {
			return Config{}, 0, err
		}
		if before == after {
			return cfg, after, nil
		}
	}
	return Config{}, 0, ErrConfigRevisionConflict
}

// UpdateAtRevision is a cross-process compare-and-swap for typed non-secret
// config fields. It performs load, verify, mutate, validate and durable save
// under the same companion lock used by CLI, Desktop and root lifecycle.
// Tunnel credentials are always preserved by an explicit Keep operation;
// they cannot be changed through this API.
func UpdateAtRevision(root string, expected int64, mutate func(*Config) error) (int64, error) {
	if expected < 0 || mutate == nil {
		return 0, errors.New("expected config generation and mutation callback are required")
	}
	var committed int64
	err := WithRootTransaction(root, func() error {
		if err := ValidateExistingRootState(root); err != nil {
			return err
		}
		current, err := RevisionAt(root)
		if err != nil {
			return err
		}
		if current != expected {
			return ErrConfigRevisionConflict
		}
		cfg, err := LoadAt(root)
		if err != nil {
			return err
		}
		// A legacy load may persist a migration. Do not apply a patch against
		// the pre-migration generation or silently rewrite its normalized data.
		reloaded, err := RevisionAt(root)
		if err != nil {
			return err
		}
		if reloaded != expected {
			return ErrConfigRevisionConflict
		}
		previousRuntime, previousAdmin := cfg.Tunnel.APIKey, cfg.Tunnel.Admin.Key
		if err := mutate(&cfg); err != nil {
			return err
		}
		if cfg.Tunnel.APIKey != previousRuntime || cfg.Tunnel.Admin.Key != previousAdmin {
			return errors.New("credential mutation requires an explicit Keep/Set/Clear/Revoke operation")
		}
		if err := Validate(cfg); err != nil {
			return err
		}
		if err := SaveAtWithTunnelCredentialMutations(root, cfg, TunnelCredentialMutations{
			RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialKeep},
			AdminKey:   TunnelCredentialMutation{Operation: TunnelCredentialKeep},
		}); err != nil {
			return err
		}
		committed, err = RevisionAt(root)
		if err != nil {
			return err
		}
		if committed != expected+1 {
			return errors.New("configuration generation changed unexpectedly during a transaction; explicit recovery required")
		}
		return nil
	})
	return committed, err
}
