package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/secretstore"
)

var cloudflareTokenEnvPattern = regexp.MustCompile(`^CM_SECRET_[A-Za-z0-9_]+$`)
var legacyCloudflareTokenEnvPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

var CloudflareManagedSecretName = secretstore.AccountName(secretstore.DomainTunnel, "cloudflare-managed-token")

func ValidateCloudflare(cfg Config) error {
	cloudflare := cfg.Integrations.Cloudflare
	if cloudflare.Managed.TokenEnv != "" && !cloudflareTokenEnvPattern.MatchString(cloudflare.Managed.TokenEnv) {
		return &diagnostic.Error{
			Title:   "Invalid Cloudflare managed token environment variable",
			Summary: "transports.cloudflare.managed.token_env must be an environment variable name, not a token value.",
			Details: []string{"Use a CM_SECRET_ prefixed environment variable for one-time import into SecretStore."},
			Actions: []diagnostic.Action{{Title: "Set the managed token environment variable", Command: "cm transport cloudflare managed token env CM_SECRET_CLOUDFLARE_TOKEN"}},
		}
	}
	if !cloudflare.Quick.Enabled && !cloudflare.Managed.Enabled {
		return nil
	}
	if !cloudflare.Auth.Enabled {
		return &diagnostic.Error{
			Title:   "Cloudflare MCP authentication is disabled",
			Summary: "Public Cloudflare ingress requires transports.cloudflare.auth.enabled=true and its own bearer authentication.",
			Details: []string{"Cloudflare authentication is independent of local HTTP MCP authentication."},
			Actions: []diagnostic.Action{{Title: "Enable Cloudflare authentication", Command: "cm transport cloudflare auth enable"}},
		}
	}
	if cloudflare.Auth.TokenHash == "" {
		return &diagnostic.Error{
			Title:   "Cloudflare bearer credential is missing",
			Summary: "Cloudflare MCP ingress requires its own bearer credential before public ingress can be enabled.",
			Details: []string{"A local HTTP MCP token cannot authorize the separate Cloudflare transport."},
			Actions: []diagnostic.Action{{Title: "Create a Cloudflare bearer credential", Command: "cm transport cloudflare auth rotate"}},
		}
	}
	return nil
}

func migrateCloudflareManagedTokenEnvironment(cfg *Config) (bool, error) {
	name := cfg.Integrations.Cloudflare.Managed.TokenEnv
	if name == "" || cloudflareTokenEnvPattern.MatchString(name) {
		return false, nil
	}
	if name == "CF_TUNNEL_TOKEN" {
		cfg.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_CLOUDFLARE_TOKEN"
		return true, nil
	}
	if !legacyCloudflareTokenEnvPattern.MatchString(name) {
		return false, errors.New("transports.cloudflare.managed.token_env must name an environment variable, not a token")
	}
	cfg.Integrations.Cloudflare.Managed.TokenEnv = secretstore.EnvironmentPrefix + name
	return true, nil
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
		return false, errors.New("legacy Cloudflare ingress has no transports.cloudflare.auth.token_hash; explicit Cloudflare credential recovery required")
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
		if err := validateCloudflareFields(current, "transports.cloudflare"); err != nil {
			return false, err
		}
	}
	if !hasLegacy {
		return false, nil
	}
	if err := validateCloudflareFields(legacy, "transports.cloudflare"); err != nil {
		return false, err
	}
	encoded, err := json.Marshal(legacy)
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(encoded, &cfg.Integrations.Cloudflare); err != nil {
		return false, fmt.Errorf("decode legacy cloudflare configuration: %w", err)
	}
	if value := cfg.Integrations.Cloudflare.Managed.TokenEnv; value != "" && !legacyCloudflareTokenEnvPattern.MatchString(value) {
		return false, errors.New("transports.cloudflare.managed.token_env must name an environment variable, not a token")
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
