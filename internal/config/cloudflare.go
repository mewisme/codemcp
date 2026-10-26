package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"

	"go.mewis.me/codemcp/internal/configformat"
)

var cloudflareTokenEnvPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func ValidateCloudflare(cfg Config) error {
	cloudflare := cfg.Integrations.Cloudflare
	if cloudflare.Managed.TokenEnv != "" && !cloudflareTokenEnvPattern.MatchString(cloudflare.Managed.TokenEnv) {
		return errors.New("integrations.cloudflare.managed.token_env must be a valid environment variable name, not a token")
	}
	if !cloudflare.Quick.Enabled && !cloudflare.Managed.Enabled {
		return nil
	}
	if !cfg.HTTP.MCP.Auth.Enabled {
		return errors.New("Cloudflare MCP ingress requires authentication; disable integrations.cloudflare.quick.enabled and integrations.cloudflare.managed.enabled before disabling MCP auth")
	}
	if cfg.HTTP.MCP.Auth.TokenHash == "" {
		return errors.New("Cloudflare MCP ingress requires authentication with a configured MCP token; run cm auth mcp create")
	}
	if cloudflare.Managed.Enabled && cloudflare.Managed.TokenEnv == "" {
		return errors.New("integrations.cloudflare.managed.token_env must name a token-bearing environment variable")
	}
	return nil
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
		if name != "quick" && name != "managed" {
			return fmt.Errorf("%s contains unsupported key %q", path, name)
		}
		group, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("%s.%s must be an object", path, name)
		}
		for key, value := range group {
			if key != "enabled" && !(name == "managed" && key == "token_env") {
				return fmt.Errorf("%s.%s contains unsupported key %q", path, name, key)
			}
			if key == "enabled" {
				if _, ok := value.(bool); !ok {
					return fmt.Errorf("%s.%s.enabled must be a boolean", path, name)
				}
			} else if _, ok := value.(string); !ok {
				return fmt.Errorf("%s.%s.token_env must be a string", path, name)
			}
		}
	}
	return nil
}
