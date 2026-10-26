package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

var cloudflareTokenEnvPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func ValidateCloudflare(cfg Config) error {
	cloudflare := cfg.Integrations.Cloudflare
	if cloudflare.Managed.TokenEnv != "" && !cloudflareTokenEnvPattern.MatchString(cloudflare.Managed.TokenEnv) {
		return errors.New("transports.cloudflare.managed.token_env must be a valid environment variable name, not a token")
	}
	if !cloudflare.Quick.Enabled && !cloudflare.Managed.Enabled {
		return nil
	}
	if !cloudflare.Auth.Enabled {
		return errors.New("Cloudflare MCP ingress requires transports.cloudflare.auth.enabled=true")
	}
	if cloudflare.Auth.TokenHash == "" {
		return errors.New("Cloudflare MCP ingress requires its own bearer credential; create a Cloudflare auth token before enabling public ingress")
	}
	if cloudflare.Managed.Enabled && cloudflare.Managed.TokenEnv == "" {
		return errors.New("transports.cloudflare.managed.token_env must name a token-bearing environment variable")
	}
	return nil
}

func migrateLegacyCloudflareAuth(data []byte, configPath string, cfg *Config, allowRecovery bool) (bool, error) {
	decoded, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := decoded.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	if transports, ok := root["transports"].(map[string]any); ok {
		cloudflare, _ := transports["cloudflare"].(map[string]any)
		if _, exists := cloudflare["auth"]; exists {
			return false, nil
		}
	}
	cloudflare := cfg.Integrations.Cloudflare
	if !cloudflare.Quick.Enabled && !cloudflare.Managed.Enabled {
		return false, nil
	}
	integrationsRoot, _ := root["integrations"].(map[string]any)
	current, _ := integrationsRoot["cloudflare"].(map[string]any)
	if _, exists := current["auth"]; exists {
		return false, nil
	}
	legacy, _ := root["cloudflare"].(map[string]any)
	if _, exists := legacy["auth"]; exists {
		return false, nil
	}
	if cloudflare.Auth.TokenHash == "" {
		cloudflare.Auth.TokenHash = cfg.HTTP.MCP.Auth.TokenHash
	}
	if cloudflare.Auth.TokenHash == "" && !allowRecovery {
		return false, errors.New("legacy Cloudflare ingress has no MCP credential hash; explicit Cloudflare credential recovery required")
	}
	cloudflare.Auth.Enabled = true
	cloudflare.Auth.LegacyBearer = true
	rootPath := filepath.Dir(configPath)
	currentToken, err := auth.LoadToken(rootPath, "cloudflare")
	if errors.Is(err, secretstore.ErrNotFound) {
		legacyToken, legacyErr := auth.LoadToken(rootPath, "mcp")
		if legacyErr != nil || !auth.VerifyToken(legacyToken, cloudflare.Auth.TokenHash) {
			if !allowRecovery {
				return false, errors.New("legacy Cloudflare credential is missing or inconsistent; explicit Cloudflare credential recovery required")
			}
		} else if !allowRecovery {
			if err := auth.MutateToken(rootPath, "cloudflare", auth.TokenMutation{Operation: secretstore.MutationSet, Value: legacyToken}); err != nil {
				return false, fmt.Errorf("preserve legacy Cloudflare token: %w", err)
			}
		}
	} else if err != nil {
		return false, fmt.Errorf("read preserved Cloudflare credential: %w", err)
	} else if !auth.VerifyToken(currentToken, cloudflare.Auth.TokenHash) && !allowRecovery {
		return false, errors.New("preserved Cloudflare credential does not match the legacy hash; explicit recovery required")
	}
	cfg.Integrations.Cloudflare = cloudflare
	return true, nil
}

func migrateLegacyCloudflareConfig(data []byte, cfg *Config) (bool, error) {
	decoded, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := decoded.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	legacy, hasLegacy := root["cloudflare"]
	integrationsRoot, _ := root["integrations"].(map[string]any)
	current, hasCurrent := integrationsRoot["cloudflare"]
	if hasLegacy && hasCurrent {
		return false, errors.New("configuration contains both legacy cloudflare and integrations.cloudflare; remove one representation before loading")
	}
	if hasCurrent {
		if err := validateCloudflareFields(current, "integrations.cloudflare"); err != nil {
			return false, err
		}
	}
	if !hasLegacy {
		return false, nil
	}
	if err := validateCloudflareFields(legacy, "cloudflare"); err != nil {
		return false, err
	}
	encoded, err := json.Marshal(legacy)
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(encoded, &cfg.Integrations.Cloudflare); err != nil {
		return false, fmt.Errorf("decode legacy cloudflare configuration: %w", err)
	}
	if value := cfg.Integrations.Cloudflare.Managed.TokenEnv; value != "" && !cloudflareTokenEnvPattern.MatchString(value) {
		return false, errors.New("legacy cloudflare.managed.token_env must name an environment variable, not a token")
	}
	return true, nil
}

func validateCloudflareFields(value any, path string) error {
	root, ok := value.(map[string]any)
	if !ok {
		return fmt.Errorf("%s must be an object", path)
	}
	for name, raw := range root {
		if name != "quick" && name != "managed" && name != "auth" {
			return fmt.Errorf("%s contains unsupported key %q", path, name)
		}
		group, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("%s.%s must be an object", path, name)
		}
		for key, value := range group {
			if key != "enabled" && !(name == "managed" && key == "token_env") && !(name == "auth" && (key == "token_hash" || key == "legacy_bearer")) {
				return fmt.Errorf("%s.%s contains unsupported key %q", path, name, key)
			}
			if key == "enabled" || key == "legacy_bearer" {
				if _, ok := value.(bool); !ok {
					return fmt.Errorf("%s.%s.%s must be a boolean", path, name, key)
				}
			} else if _, ok := value.(string); !ok {
				return fmt.Errorf("%s.%s.%s must be a string", path, name, key)
			}
		}
	}
	return nil
}
