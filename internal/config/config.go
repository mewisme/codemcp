package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/attribution"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations"
	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

type Config struct {
	HTTP          HTTPConfig          `json:"-"`
	Agent         AgentConfig         `json:"agent"`
	Permissions   PermissionsConfig   `json:"permissions"`
	Shell         ShellConfig         `json:"shell"`
	Notifications NotificationsConfig `json:"notifications"`
	Approval      ApprovalConfig      `json:"approval"`
	Explain       ExplainConfig       `json:"explain"`
	Telemetry     TelemetryConfig     `json:"telemetry"`
	Attribution   AttributionConfig   `json:"attribution"`
	Telegram      TelegramConfig      `json:"telegram"`
	Integrations  IntegrationsConfig  `json:"integrations"`
	Tunnel        tunnel.Config       `json:"-"`
}

const configRecoveryMarker = ".cm-config-recovery-required"

type AgentConfig struct {
	DefaultBackend string `json:"default_backend"`
	MaxParallel    int    `json:"max_parallel"`
}

type TelemetryConfig struct {
	Enabled bool `json:"enabled"`
}

type AttributionConfig = attribution.Config

type TelegramConfig struct {
	Enabled        bool                      `json:"enabled"`
	AllowedUserIDs []int64                   `json:"allowed_user_ids"`
	TopicsEnabled  bool                      `json:"topics_enabled"`
	LogsMiniApp    TelegramLogsMiniAppConfig `json:"logs_mini_app"`
}

type TelegramLogsMiniAppConfig struct {
	Enabled bool `json:"enabled"`
}

type ApprovalConfig struct {
	Semantic SemanticApprovalConfig `json:"semantic"`
}

type ExplainMode string

const (
	ExplainOff    ExplainMode = "off"
	ExplainManual ExplainMode = "manual"
	ExplainAuto   ExplainMode = "auto"
)

type ExplainConfig struct {
	Mode ExplainMode `json:"mode"`
}

type ApprovalExplainMode = ExplainMode
type ApprovalExplainConfig = ExplainConfig

const (
	ApprovalExplainOff    = ExplainOff
	ApprovalExplainManual = ExplainManual
	ApprovalExplainAuto   = ExplainAuto
)

type SemanticApprovalConfig struct {
	Enabled           bool    `json:"enabled"`
	Provider          string  `json:"provider"`
	TimeoutMS         int     `json:"timeout_ms"`
	MinimumConfidence float64 `json:"minimum_confidence"`
	FailMode          string  `json:"fail_mode"`
	LowAction         string  `json:"low_action"`
	MediumAction      string  `json:"medium_action"`
	HighAction        string  `json:"high_action"`
	CriticalAction    string  `json:"critical_action"`
}

type PermissionsConfig struct {
	AllowDirs      []string `json:"allow_dirs"`
	MCPConfigRead  bool     `json:"mcp_config_read"`
	MCPConfigWrite bool     `json:"mcp_config_write"`
}

type ShellConfig struct {
	Path        []string                         `json:"path"`
	Execution   ShellExecutionConfig             `json:"execution"`
	Environment ShellEnvironmentConfig           `json:"environment"`
	Workspaces  map[string]ShellWorkspaceOverlay `json:"workspaces"`
}

// ShellWorkspaceOverlay is operator-owned configuration stored only in global
// config.json. It deliberately has no nested workspace overrides.
type ShellWorkspaceOverlay struct {
	Path        []string               `json:"path"`
	Execution   ShellExecutionConfig   `json:"execution"`
	Environment ShellEnvironmentConfig `json:"environment"`
}

// ToShellConfig converts one workspace overlay for ApplyShellConfigOverlay.
// The result owns its slices and maps and cannot carry nested overlays.
func (value ShellWorkspaceOverlay) ToShellConfig() ShellConfig {
	return cloneShellConfig(ShellConfig{Path: value.Path, Execution: value.Execution, Environment: value.Environment})
}

type ShellExecutionMode string

const (
	ShellExecutionSandbox ShellExecutionMode = "sandbox"
	ShellExecutionHost    ShellExecutionMode = "host"
)

type ShellExecutionConfig struct {
	Mode ShellExecutionMode `json:"mode"`
}

type ShellEnvironmentInheritance string

const (
	ShellEnvironmentInheritAll      ShellEnvironmentInheritance = "all"
	ShellEnvironmentInheritNone     ShellEnvironmentInheritance = "none"
	ShellEnvironmentInheritSelected ShellEnvironmentInheritance = "selected"
)

type ShellEnvironmentConfig struct {
	Inherit     ShellEnvironmentInheritance `json:"inherit"`
	Names       []string                    `json:"names"`
	Set         map[string]string           `json:"set"`
	Unset       []string                    `json:"unset"`
	PathPrepend []string                    `json:"path_prepend"`
	PathAppend  []string                    `json:"path_append"`
}

type NotificationsConfig struct {
	Approval      ApprovalNotificationConfig      `json:"approval"`
	Completion    CompletionNotificationConfig    `json:"completion"`
	BackgroundJob BackgroundJobNotificationConfig `json:"background_job"`
}

type ApprovalNotificationConfig struct {
	Enabled  bool `json:"enabled"`
	Pending  bool `json:"pending"`
	Resolved bool `json:"resolved"`
	Shell    bool `json:"shell"`
	Telegram bool `json:"telegram"`
}

type CompletionNotificationConfig struct {
	Enabled  bool `json:"enabled"`
	Shell    bool `json:"shell"`
	Telegram bool `json:"telegram"`
}

type BackgroundJobNotificationConfig struct {
	Enabled  bool `json:"enabled"`
	Shell    bool `json:"shell"`
	Telegram bool `json:"telegram"`
}

type HTTPConfig struct {
	Exposure ExposureConfig     `json:"exposure"`
	Security HTTPSecurityConfig `json:"security"`
	MCP      MCPHTTPConfig      `json:"mcp"`
}

type CloudflareConfig struct {
	Quick   CloudflareQuickConfig   `json:"quick"`
	Managed CloudflareManagedConfig `json:"managed"`
	Auth    CloudflareAuthConfig    `json:"auth"`
}

type CloudflareAuthConfig struct {
	Enabled      bool   `json:"enabled"`
	TokenHash    string `json:"token_hash,omitempty"`
	LegacyBearer bool   `json:"legacy_bearer"`
}

type CloudflareQuickConfig struct {
	Enabled bool `json:"enabled"`
}

type CloudflareManagedConfig struct {
	Enabled  bool   `json:"enabled"`
	TokenEnv string `json:"token_env"`
}

type HTTPSecurityConfig struct {
	AllowInsecure                bool `json:"allow_insecure"`
	AllowUnauthenticatedLoopback bool `json:"allow_unauthenticated_loopback"`
}

type ExposureMode string

const (
	ExposureNone       ExposureMode = "none"
	ExposureAll        ExposureMode = "all"
	ExposureWildcard   ExposureMode = "0.0.0.0"
	ExposureInterfaces ExposureMode = "interfaces"
)

type ExposureConfig struct {
	Mode       ExposureMode `json:"mode"`
	Interfaces []string     `json:"interfaces"`
}

type MCPHTTPConfig struct {
	Enabled bool              `json:"enabled"`
	Port    int               `json:"port"`
	Auth    MCPHTTPAuthConfig `json:"auth"`
}

type MCPHTTPAuthConfig struct {
	Enabled      bool   `json:"enabled"`
	TokenHash    string `json:"token_hash,omitempty"`
	LegacyBearer bool   `json:"legacy_bearer"`
}

type legacyServerConfig struct {
	Enabled                      bool           `json:"enabled"`
	Port                         int            `json:"port"`
	Expose                       ExposureConfig `json:"expose"`
	AllowInsecureHTTP            bool           `json:"allow_insecure_http"`
	AllowUnauthenticatedLoopback bool           `json:"allow_unauthenticated_loopback"`
}

type legacyAdminConfig struct {
	Enabled bool `json:"enabled"`
	Port    int  `json:"port"`
}

type legacyAuthConfig struct {
	MCPEnabled      bool   `json:"mcp_enabled"`
	MCPLegacyBearer bool   `json:"mcp_legacy_bearer"`
	AdminEnabled    bool   `json:"admin_enabled"`
	MCPTokenHash    string `json:"mcp_token_hash,omitempty"`
	AdminTokenHash  string `json:"admin_token_hash,omitempty"`
}

type IntegrationsConfig struct {
	Ponytail   integrations.Ponytail   `json:"ponytail"`
	Karpathy   integrations.Karpathy   `json:"karpathy"`
	Caveman    integrations.Caveman    `json:"caveman"`
	Fanout     integrations.Fanout     `json:"fanout"`
	RTK        integrations.RTK        `json:"rtk"`
	CodeGraph  integrations.CodeGraph  `json:"codegraph"`
	TypeSafe   integrations.TypeSafe   `json:"typesafe"`
	Browser    integrations.Browser    `json:"browser"`
	ChatGPTWeb integrations.ChatGPTWeb `json:"chatgpt_web"`
	Cloudflare CloudflareConfig        `json:"-"`
}

func (value IntegrationsConfig) Runtime() integrations.Config {
	return integrations.Config{
		Ponytail: value.Ponytail, Caveman: value.Caveman, Fanout: value.Fanout,
		Karpathy: value.Karpathy,
		RTK:      value.RTK, CodeGraph: value.CodeGraph, TypeSafe: value.TypeSafe,
		Browser: value.Browser, ChatGPTWeb: value.ChatGPTWeb,
	}
}

func defaultIntegrations() IntegrationsConfig {
	base := integrations.Default()
	return IntegrationsConfig{
		Ponytail: base.Ponytail, Caveman: base.Caveman, Fanout: base.Fanout,
		Karpathy: base.Karpathy,
		RTK:      base.RTK, CodeGraph: base.CodeGraph, TypeSafe: base.TypeSafe,
		Browser: base.Browser, ChatGPTWeb: base.ChatGPTWeb,
		Cloudflare: CloudflareConfig{Managed: CloudflareManagedConfig{TokenEnv: "CM_SECRET_CLOUDFLARE_TOKEN"}, Auth: CloudflareAuthConfig{Enabled: true, LegacyBearer: true}},
	}
}

func Default() Config {
	return Config{
		HTTP: HTTPConfig{
			Exposure: ExposureConfig{Mode: ExposureNone, Interfaces: []string{}},
			Security: HTTPSecurityConfig{},
			MCP: MCPHTTPConfig{Enabled: false, Port: 37421, Auth: MCPHTTPAuthConfig{
				Enabled: true, LegacyBearer: true,
			}},
		},
		Agent:       AgentConfig{DefaultBackend: "chatgpt-web", MaxParallel: 5},
		Permissions: PermissionsConfig{AllowDirs: []string{}, MCPConfigRead: true, MCPConfigWrite: true},
		Shell: ShellConfig{Path: []string{}, Execution: ShellExecutionConfig{Mode: ShellExecutionSandbox}, Workspaces: map[string]ShellWorkspaceOverlay{},
			Environment: ShellEnvironmentConfig{Names: []string{}, Set: map[string]string{},
				Unset: []string{}, PathPrepend: []string{}, PathAppend: []string{}}},
		Notifications: NotificationsConfig{
			Approval: ApprovalNotificationConfig{
				Enabled: true, Pending: true, Resolved: true, Shell: true, Telegram: true,
			},
			Completion: CompletionNotificationConfig{Enabled: true, Shell: true, Telegram: true},
			BackgroundJob: BackgroundJobNotificationConfig{
				Enabled: false, Shell: true, Telegram: true,
			},
		},
		Approval: ApprovalConfig{
			Semantic: SemanticApprovalConfig{
				Enabled: true, Provider: "typesafe", TimeoutMS: 1500, MinimumConfidence: 0.8,
				FailMode: "require_approval", LowAction: "allow", MediumAction: "require_approval",
				HighAction: "require_approval", CriticalAction: "deny",
			},
		},
		Explain:      ExplainConfig{Mode: ExplainOff},
		Telemetry:    TelemetryConfig{Enabled: true},
		Attribution:  attribution.DefaultConfig(),
		Telegram:     TelegramConfig{Enabled: true, AllowedUserIDs: []int64{}, TopicsEnabled: true, LogsMiniApp: TelegramLogsMiniAppConfig{Enabled: true}},
		Integrations: defaultIntegrations(),
		Tunnel:       tunnel.Config{Enabled: true, Admin: tunnel.AdminConfig{Enabled: true, EnabledSet: true}},
	}
}

func (value *ExposureConfig) UnmarshalJSON(data []byte) error {
	var legacy bool
	if err := json.Unmarshal(data, &legacy); err == nil {
		if legacy {
			*value = ExposureConfig{Mode: ExposureWildcard, Interfaces: []string{}}
		} else {
			*value = ExposureConfig{Mode: ExposureNone, Interfaces: []string{}}
		}
		return nil
	}
	type exposureAlias ExposureConfig
	var decoded exposureAlias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return fmt.Errorf("transports.http.exposure must be a boolean or exposure object: %w", err)
	}
	*value = NormalizeExposure(ExposureConfig(decoded))
	return nil
}

func NormalizeExposure(value ExposureConfig) ExposureConfig {
	value.Mode = ExposureMode(strings.ToLower(strings.TrimSpace(string(value.Mode))))
	if value.Mode != ExposureInterfaces {
		value.Interfaces = []string{}
		return value
	}
	names := make([]string, 0, len(value.Interfaces))
	seen := map[string]struct{}{}
	for _, name := range value.Interfaces {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		names = append(names, name)
	}
	sort.Strings(names)
	value.Interfaces = names
	return value
}

func ParseExposure(raw string) (ExposureConfig, error) {
	value := strings.TrimSpace(raw)
	switch strings.ToLower(value) {
	case "all":
		return ExposureConfig{Mode: ExposureAll, Interfaces: []string{}}, nil
	case "true", "0.0.0.0", "wildcard":
		return ExposureConfig{Mode: ExposureWildcard, Interfaces: []string{}}, nil
	case "false", "none":
		return ExposureConfig{Mode: ExposureNone, Interfaces: []string{}}, nil
	case "", "interfaces":
		return ExposureConfig{}, errors.New("transports.http.exposure must be none, all, 0.0.0.0, or a comma-separated interface list")
	}
	exposure := NormalizeExposure(ExposureConfig{Mode: ExposureInterfaces, Interfaces: strings.Split(value, ",")})
	if len(exposure.Interfaces) == 0 {
		return ExposureConfig{}, errors.New("transports.http.exposure.interfaces cannot be empty")
	}
	return exposure, nil
}

func ExposureEqual(left, right ExposureConfig) bool {
	left = NormalizeExposure(left)
	right = NormalizeExposure(right)
	if left.Mode != right.Mode || len(left.Interfaces) != len(right.Interfaces) {
		return false
	}
	for index := range left.Interfaces {
		if left.Interfaces[index] != right.Interfaces[index] {
			return false
		}
	}
	return true
}

func Load() (Config, error) {
	source, err := Source()
	if err != nil {
		return Config{}, err
	}
	return loadAt(source.Path, configformat.StructuredPathFrom(source.Path, "tunnel"))
}

func LoadAt(root string) (Config, error) {
	root = filepath.Clean(strings.TrimSpace(root))
	if root == "." || root == "" {
		return Config{}, errors.New("config root is required")
	}
	path := configformat.StructuredPath(root, "config")
	return loadAt(path, configformat.StructuredPath(root, "tunnel"))
}

func LoadRuntime() (Config, error) {
	source, err := Source()
	if err != nil {
		return Config{}, err
	}
	return loadRuntimeAt(source.Path, configformat.StructuredPathFrom(source.Path, "tunnel"))
}

func LoadForCloudflareAuthRecovery() (Config, error) {
	source, err := Source()
	if err != nil {
		return Config{}, err
	}
	return loadAtWithCloudflareAuthRecovery(source.Path, configformat.StructuredPathFrom(source.Path, "tunnel"))
}

func loadAtWithCloudflareAuthRecovery(configPath, secretPath string) (Config, error) {
	return loadAtWithRecoveryPolicy(configPath, secretPath, tunnelSecretLoadPolicy{}, true)
}

func LoadForTunnelRuntimeKeyReplacement() (Config, error) {
	return loadForTunnelSecretReplacement(tunnelSecretLoadPolicy{allowMissingRuntime: true})
}

func LoadForTunnelAdminKeyReplacement() (Config, error) {
	return loadForTunnelSecretReplacement(tunnelSecretLoadPolicy{allowMissingAdmin: true})
}

func LoadForTunnelSecretReplacement(runtimeKey, adminKey bool) (Config, error) {
	return loadForTunnelSecretReplacement(tunnelSecretLoadPolicy{allowMissingRuntime: runtimeKey, allowMissingAdmin: adminKey})
}

func loadForTunnelSecretReplacement(policy tunnelSecretLoadPolicy) (Config, error) {
	source, err := Source()
	if err != nil {
		return Config{}, err
	}
	return loadAtWithTunnelSecretPolicy(source.Path, configformat.StructuredPathFrom(source.Path, "tunnel"), policy)
}

func loadAt(configPath, secretPath string) (Config, error) {
	return loadAtWithTunnelSecretPolicy(configPath, secretPath, tunnelSecretLoadPolicy{})
}

func loadRuntimeAt(configPath, secretPath string) (Config, error) {
	return loadAtWithTunnelSecretPolicy(configPath, secretPath, tunnelSecretLoadPolicy{allowMissingRuntime: true, allowMissingAdmin: true})
}

func loadAtWithTunnelSecretPolicy(configPath, secretPath string, policy tunnelSecretLoadPolicy) (Config, error) {
	return loadAtWithRecoveryPolicy(configPath, secretPath, policy, false)
}

func loadAtWithRecoveryPolicy(configPath, secretPath string, policy tunnelSecretLoadPolicy, recoverCloudflareAuth bool) (Config, error) {
	cfg := Default()
	if err := rejectOrphanedConfigSave(configPath, secretPath); err != nil {
		return cfg, err
	}
	data, _, err := readConfigFile(configPath)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return cfg, err
	}
	if err := configformat.Unmarshal(configformat.JSON, data, &cfg); err != nil {
		return cfg, err
	}
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		return cfg, err
	}
	// Preserve unset inheritance as the legacy restricted managed-agent policy.
	// Only an explicit persisted "all" can enable full host inheritance.
	cfg.Shell.Execution.Mode = cfg.Shell.Effective().Execution.Mode
	// Old releases persisted an independent Admin HTTP endpoint. Its input is
	// accepted for upgrade, but never becomes an active setting or output.
	retiredAdmin, err := containsRetiredHTTPAdmin(data)
	if err != nil {
		return cfg, err
	}
	legacyNotifications, err := migrateLegacyNotificationConfig(data, &cfg)
	if err != nil {
		return cfg, err
	}
	legacyHTTP, err := migrateLegacyHTTPConfig(data, &cfg)
	if err != nil {
		return cfg, err
	}
	legacyExplain, err := migrateLegacyExplainConfig(data, &cfg)
	if err != nil {
		return cfg, err
	}
	legacyCloudflare, err := migrateLegacyCloudflareConfig(data, &cfg)
	if err != nil {
		return cfg, err
	}
	legacyManagedTokenEnv, err := migrateCloudflareManagedTokenEnvironment(&cfg)
	if err != nil {
		return cfg, err
	}
	legacySchema, err := legacyTransportSchema(data)
	if err != nil {
		return cfg, err
	}
	if legacySchema && !recoverCloudflareAuth {
		if err := backupTransportMigration(configPath, data); err != nil {
			return cfg, fmt.Errorf("back up released configuration before migration: %w", err)
		}
	}
	legacyCloudflareAuth, err := migrateLegacyCloudflareAuth(data, configPath, &cfg, recoverCloudflareAuth)
	if err != nil {
		return cfg, err
	}
	cfg.HTTP.Exposure = NormalizeExposure(cfg.HTTP.Exposure)
	legacyRuntime, legacyAdmin := cfg.Tunnel.APIKey, cfg.Tunnel.Admin.Key
	legacyRuntimeMarker := legacyRuntime == secretFileMarker
	legacyAdminMarker := legacyAdmin == secretFileMarker
	if legacyRuntimeMarker {
		legacyRuntime = ""
	}
	if legacyAdminMarker {
		legacyAdmin = ""
	}
	migrateSecrets, err := loadTunnelSecretsWithPolicy(secretPath, &cfg.Tunnel, legacyRuntime, legacyAdmin, legacyRuntimeMarker, legacyAdminMarker, policy)
	if err != nil {
		return cfg, err
	}
	if (legacySchema || retiredAdmin || legacyNotifications || legacyHTTP || legacyExplain || legacyCloudflare || legacyCloudflareAuth || legacyManagedTokenEnv || migrateSecrets || legacyRuntime != "" || legacyAdmin != "") && !recoverCloudflareAuth {
		if err := saveAt(configPath, secretPath, cfg); err != nil {
			return cfg, fmt.Errorf("migrate configuration: %w", err)
		}
	}
	return cfg, nil
}

func containsRetiredHTTPAdmin(data []byte) (bool, error) {
	decoded, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := decoded.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	http, _ := root["http"].(map[string]any)
	_, exists := http["admin"]
	return exists, nil
}

// migrateLegacyNotificationConfig preserves explicitly disabled provider preferences
// from released configurations and rewrites them under their canonical keys.
func migrateLegacyNotificationConfig(data []byte, cfg *Config) (bool, error) {
	rootValue, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := rootValue.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	notifications, ok := root["notifications"].(map[string]any)
	if !ok {
		return false, nil
	}
	groups := map[string]map[string]*bool{
		"approval": {
			"desktop_enabled":  &cfg.Notifications.Approval.Shell,
			"telegram_enabled": &cfg.Notifications.Approval.Telegram,
		},
		"completion": {
			"desktop_enabled":  &cfg.Notifications.Completion.Shell,
			"telegram_enabled": &cfg.Notifications.Completion.Telegram,
		},
		"background_job": {
			"desktop_enabled":  &cfg.Notifications.BackgroundJob.Shell,
			"telegram_enabled": &cfg.Notifications.BackgroundJob.Telegram,
		},
	}
	migrated := false
	for groupName, oldFields := range groups {
		group, ok := notifications[groupName].(map[string]any)
		if !ok {
			continue
		}
		for legacyKey, target := range oldFields {
			raw, exists := group[legacyKey]
			if !exists {
				continue
			}
			canonicalKey := "telegram"
			if legacyKey == "desktop_enabled" {
				canonicalKey = "shell"
			}
			value, valid := raw.(bool)
			if !valid {
				return false, fmt.Errorf("notifications.%s.%s must be a boolean", groupName, legacyKey)
			}
			// A previous save may have written the canonical default while
			// retaining the old key. Prefer the explicit canonical value.
			if _, exists := group[canonicalKey]; !exists {
				*target = value
			}
			migrated = true
		}
	}
	return migrated, nil
}

func migrateLegacyExplainConfig(data []byte, cfg *Config) (bool, error) {
	if cfg == nil {
		return false, errors.New("config is required")
	}
	rootAny, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := rootAny.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	approvalObject, _ := root["approval"].(map[string]any)
	rawExplain, exists := approvalObject["explain"]
	_, hasCanonical := root["explain"]
	if hasCanonical && exists {
		return false, errors.New("configuration contains both canonical explain and legacy approval.explain roots; remove one representation before loading")
	}
	if hasCanonical {
		return false, nil
	}
	if !exists {
		return false, nil
	}
	explainObject, ok := rawExplain.(map[string]any)
	if !ok {
		return false, errors.New("legacy approval.explain configuration must be an object")
	}
	for key := range explainObject {
		if key != "mode" {
			return false, fmt.Errorf("legacy approval.explain configuration contains unsupported key %q", key)
		}
	}
	rawMode, exists := explainObject["mode"]
	if !exists {
		return true, nil
	}
	modeText, ok := rawMode.(string)
	if !ok {
		return false, errors.New("legacy approval.explain.mode must be a string")
	}
	mode := ExplainMode(strings.ToLower(strings.TrimSpace(modeText)))
	switch mode {
	case ExplainOff, ExplainManual, ExplainAuto:
		cfg.Explain.Mode = mode
	default:
		return false, fmt.Errorf("legacy approval.explain.mode must be off, manual, or auto: %q", modeText)
	}
	return true, nil
}

func migrateLegacyHTTPConfig(data []byte, cfg *Config) (bool, error) {
	if cfg == nil {
		return false, errors.New("config is required")
	}
	rootAny, err := configformat.DecodeGeneric(configformat.JSON, data)
	if err != nil {
		return false, err
	}
	root, ok := rootAny.(map[string]any)
	if !ok {
		return false, errors.New("configuration must be an object")
	}
	_, hasHTTP := root["http"]
	hasLegacy := false
	for _, key := range []string{"server", "admin", "auth"} {
		if _, exists := root[key]; exists {
			hasLegacy = true
		}
	}
	if hasHTTP && hasLegacy {
		return false, errors.New("configuration contains conflicting legacy http and server/admin/auth roots; migrate to transports.http")
	}
	if !hasLegacy {
		return false, nil
	}
	if err := validateLegacyHTTPConfig(root); err != nil {
		return false, err
	}

	legacy := struct {
		Server legacyServerConfig `json:"server"`
		Admin  legacyAdminConfig  `json:"admin"`
		Auth   legacyAuthConfig   `json:"auth"`
	}{
		Server: legacyServerConfig{
			Enabled: true, Port: cfg.HTTP.MCP.Port, Expose: cfg.HTTP.Exposure,
			AllowInsecureHTTP: cfg.HTTP.Security.AllowInsecure, AllowUnauthenticatedLoopback: cfg.HTTP.Security.AllowUnauthenticatedLoopback,
		},
		Auth: legacyAuthConfig{
			MCPEnabled: cfg.HTTP.MCP.Auth.Enabled, MCPLegacyBearer: cfg.HTTP.MCP.Auth.LegacyBearer,
			MCPTokenHash: cfg.HTTP.MCP.Auth.TokenHash,
		},
	}
	if err := configformat.Unmarshal(configformat.JSON, data, &legacy); err != nil {
		return false, err
	}
	if serverObject, ok := root["server"].(map[string]any); ok {
		if _, exists := serverObject["expose"]; !exists {
			if host, _ := serverObject["host"].(string); strings.TrimSpace(host) != "" {
				host = strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
				switch host {
				case "127.0.0.1", "::1", "localhost":
					legacy.Server.Expose = ExposureConfig{Mode: ExposureNone, Interfaces: []string{}}
				case "0.0.0.0":
					legacy.Server.Expose = ExposureConfig{Mode: ExposureWildcard, Interfaces: []string{}}
				default:
					legacy.Server.Expose = ExposureConfig{Mode: ExposureAll, Interfaces: []string{}}
				}
			}
		}
	}
	cfg.HTTP = HTTPConfig{
		Exposure: NormalizeExposure(legacy.Server.Expose),
		Security: HTTPSecurityConfig{
			AllowInsecure: legacy.Server.AllowInsecureHTTP, AllowUnauthenticatedLoopback: legacy.Server.AllowUnauthenticatedLoopback,
		},
		MCP: MCPHTTPConfig{Enabled: legacy.Server.Enabled, Port: legacy.Server.Port, Auth: MCPHTTPAuthConfig{
			Enabled: legacy.Auth.MCPEnabled, TokenHash: legacy.Auth.MCPTokenHash, LegacyBearer: legacy.Auth.MCPLegacyBearer,
		}},
	}
	return true, nil
}

func validateLegacyHTTPConfig(root map[string]any) error {
	allowed := map[string]map[string]struct{}{
		"server": {
			"enabled": {}, "port": {}, "expose": {}, "host": {},
			"allow_insecure_http": {}, "allow_unauthenticated_loopback": {},
		},
		"admin": {"enabled": {}, "port": {}},
		"auth": {
			"mcp_enabled": {}, "mcp_legacy_bearer": {}, "admin_enabled": {},
			"mcp_token_hash": {}, "admin_token_hash": {},
		},
	}
	for _, rootKey := range []string{"server", "admin", "auth"} {
		raw, exists := root[rootKey]
		if !exists {
			continue
		}
		object, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("legacy %s configuration must be an object", rootKey)
		}
		unknown := make([]string, 0)
		for key := range object {
			if _, ok := allowed[rootKey][key]; !ok {
				unknown = append(unknown, key)
			}
		}
		sort.Strings(unknown)
		if len(unknown) > 0 {
			return fmt.Errorf("legacy %s configuration contains unsupported keys %q; remove or migrate them before loading", rootKey, unknown)
		}
	}
	serverObject, _ := root["server"].(map[string]any)
	if rawExposure, exists := serverObject["expose"]; exists {
		if exposureObject, ok := rawExposure.(map[string]any); ok {
			unknown := make([]string, 0)
			for key := range exposureObject {
				if key != "mode" && key != "interfaces" {
					unknown = append(unknown, key)
				}
			}
			sort.Strings(unknown)
			if len(unknown) > 0 {
				return fmt.Errorf("legacy server.expose configuration contains unsupported keys %q; remove or migrate them before loading", unknown)
			}
		}
	}
	return nil
}

func Save(cfg Config) error {
	path := DefaultPath()
	return saveAt(path, configformat.StructuredPathFrom(path, "tunnel"), cfg)
}

func SaveWithTunnelCredentialMutations(cfg Config, mutations TunnelCredentialMutations) error {
	path := DefaultPath()
	return saveAtWithSecretSaver(path, configformat.StructuredPathFrom(path, "tunnel"), cfg, func(secretPath string, tunnelConfig tunnel.Config) error {
		return saveTunnelSecretAtWithMutations(secretPath, tunnelConfig, mutations)
	})
}

func SaveWithTunnelAdminVerification(cfg Config) error {
	path := DefaultPath()
	return saveAtWithTunnelAdminVerification(path, configformat.StructuredPathFrom(path, "tunnel"), cfg)
}

func saveAtWithTunnelAdminVerification(configPath, secretPath string, cfg Config) error {
	if err := requireMatchingTunnelAdminVerification(secretPath, cfg.Tunnel); err != nil {
		return err
	}
	return saveAtWithSecretSaver(configPath, secretPath, cfg, func(secretPath string, tunnelConfig tunnel.Config) error {
		return saveTunnelSecretAtWithVerification(secretPath, tunnelConfig, TunnelCredentialMutations{}, true)
	})
}

func SaveAt(root string, cfg Config) error {
	root = filepath.Clean(strings.TrimSpace(root))
	if root == "." || root == "" {
		return errors.New("config root is required")
	}
	return saveAt(configformat.StructuredPath(root, "config"), configformat.StructuredPath(root, "tunnel"), cfg)
}

func SaveAtWithTunnelCredentialMutations(root string, cfg Config, mutations TunnelCredentialMutations) error {
	root = filepath.Clean(strings.TrimSpace(root))
	if root == "." || root == "" {
		return errors.New("config root is required")
	}
	return saveAtWithSecretSaver(configformat.StructuredPath(root, "config"), configformat.StructuredPath(root, "tunnel"), cfg, func(secretPath string, tunnelConfig tunnel.Config) error {
		return saveTunnelSecretAtWithMutations(secretPath, tunnelConfig, mutations)
	})
}

func saveAt(configPath, secretPath string, cfg Config) error {
	return saveAtWithSecretSaver(configPath, secretPath, cfg, saveTunnelSecretAt)
}

func saveAtWithSecretSaver(configPath, secretPath string, cfg Config, saveSecret func(string, tunnel.Config) error) error {
	if err := ValidateMCPTransports(cfg); err != nil {
		return err
	}
	if err := ValidateCloudflare(cfg); err != nil {
		return err
	}
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		return err
	}
	if err := rejectOrphanedConfigSave(configPath, secretPath); err != nil {
		return err
	}
	root := filepath.Dir(configPath)
	persisted := cfg
	allowDirs, err := NormalizeAllowDirs(persisted.Permissions.AllowDirs)
	if err != nil {
		return err
	}
	shellPath, err := NormalizeShellPath(persisted.Shell.Path)
	if err != nil {
		return err
	}
	persisted.Permissions.AllowDirs = allowDirs
	persisted.Shell.Path = shellPath
	persisted.Shell.Execution.Mode = persisted.Shell.Effective().Execution.Mode
	persisted.HTTP.Exposure = NormalizeExposure(persisted.HTTP.Exposure)
	persisted.Tunnel.Admin.Enabled = tunnel.AdminEnabled(cfg.Tunnel)
	persisted.Tunnel.Admin.EnabledSet = true
	persisted.Tunnel.APIKey = ""
	persisted.Tunnel.Admin.Key = ""
	persisted.Tunnel.Admin.OrganizationID = ""
	persisted.Tunnel.Admin.WorkspaceID = ""
	persisted.Tunnel.Admin.TenantID = ""
	persisted.Tunnel.Admin.Verified = false
	persisted.Tunnel.Admin.ReadAccess = false
	persisted.Tunnel.Admin.ManageAccess = false
	data, err := mergeConfigData(configPath, persisted, cfg)
	if err != nil {
		return err
	}
	configSnapshot, err := snapshotFile(configPath)
	if err != nil {
		return err
	}
	secretSnapshot, err := snapshotFile(secretPath)
	if err != nil {
		return err
	}
	credentialSnapshot, err := snapshotTunnelCredentials(root)
	if err != nil {
		return err
	}
	if err := configformat.EnsureRootDirectory(root); err != nil {
		return err
	}
	if configSnapshot.exists {
		legacy, err := legacyTransportSchema(configSnapshot.data)
		if err != nil {
			return err
		}
		if legacy {
			if err := backupTransportMigration(configPath, configSnapshot.data); err != nil {
				return fmt.Errorf("back up released configuration before writing: %w", err)
			}
		}
	}
	if err := writeConfigFile(configPath, data, 0600); err != nil {
		return err
	}
	if err := saveSecret(secretPath, cfg.Tunnel); err != nil {
		return errors.Join(err, rollbackFailedConfigSave(configPath, secretPath, configSnapshot, secretSnapshot, credentialSnapshot, cfg.Tunnel, data))
	}
	if err := configformat.MarkRoot(root); err != nil {
		return errors.Join(err, rollbackFailedConfigSave(configPath, secretPath, configSnapshot, secretSnapshot, credentialSnapshot, cfg.Tunnel, data))
	}
	return nil
}

func rejectOrphanedConfigSave(configPath, secretPath string) error {
	root := filepath.Dir(configPath)
	if info, err := os.Lstat(root); err == nil {
		if !info.IsDir() {
			return fmt.Errorf("config root %q is not a directory", root)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect config root %q: %w", root, err)
	}
	if _, _, err := readConfigFile(filepath.Join(root, configRecoveryMarker)); err == nil {
		return errors.New("configuration save rollback was incomplete; explicit root recovery required")
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect configuration recovery marker: %w", err)
	}

	data, _, configErr := readConfigFile(configPath)
	markerPath := filepath.Join(root, ".cm-root")
	marker, _, markerErr := readConfigFile(markerPath)
	if markerErr == nil {
		if strings.TrimSpace(string(marker)) != "cm" {
			if errors.Is(configErr, os.ErrNotExist) {
				return fmt.Errorf("orphaned configuration: %q is missing while root marker %q is invalid", configPath, markerPath)
			}
			return fmt.Errorf("invalid managed root marker %q; refusing to replace it", markerPath)
		}
	} else if !errors.Is(markerErr, os.ErrNotExist) {
		if errors.Is(configErr, os.ErrNotExist) {
			return fmt.Errorf("orphaned configuration: %q is missing while root marker %q is unsafe: %w", configPath, markerPath, markerErr)
		}
		return fmt.Errorf("inspect managed root marker %q: %w", markerPath, markerErr)
	}
	if configErr == nil && errors.Is(markerErr, os.ErrNotExist) {
		secretDirectory := filepath.Join(root, "state", "secrets")
		entries, err := os.ReadDir(secretDirectory)
		switch {
		case err == nil && len(entries) > 0:
			return fmt.Errorf("managed root marker %q is missing while credential state remains; explicit root recovery required", markerPath)
		case err != nil && !errors.Is(err, os.ErrNotExist):
			return fmt.Errorf("inspect credential state before recovering root marker: %w", err)
		}
	}

	if configErr == nil {
		if err := validatePersistedConfigState(configPath, data); err != nil {
			return err
		}
		secretData, _, secretErr := readConfigFile(secretPath)
		if secretErr == nil {
			if err := requireConfigJSONObject(secretPath, secretData); err != nil {
				return err
			}
			if _, err := loadTunnelSecretAt(secretPath); err != nil {
				return fmt.Errorf("validate existing tunnel state %q: %w", secretPath, err)
			}
		} else if !errors.Is(secretErr, os.ErrNotExist) {
			return fmt.Errorf("inspect tunnel state %q: %w", secretPath, secretErr)
		} else if err := rejectMissingTunnelCredentialState(root, data, markerErr == nil); err != nil {
			return err
		}
		return rejectUnsafeSecretDirectories(root)
	}
	if !errors.Is(configErr, os.ErrNotExist) {
		return fmt.Errorf("inspect config path %q: %w", configPath, configErr)
	}

	for _, candidate := range orphanedConfigPaths(root, secretPath) {
		if _, err := os.Lstat(candidate); err == nil {
			return fmt.Errorf("orphaned configuration: %q is missing while managed state %q exists; restore config.json before continuing", configPath, candidate)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("inspect managed state %q: %w", candidate, err)
		}
	}

	statePath := filepath.Join(root, "state")
	info, err := os.Lstat(statePath)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("orphaned configuration: %q is missing while managed state %q exists", configPath, statePath)
		}
		entries, err := os.ReadDir(statePath)
		if err != nil {
			return fmt.Errorf("inspect managed state %q: %w", statePath, err)
		}
		for _, entry := range entries {
			candidate := filepath.Join(statePath, entry.Name())
			if entry.Name() == "secrets" && entry.IsDir() {
				secrets, err := os.ReadDir(candidate)
				if err != nil {
					return fmt.Errorf("inspect secret state %q: %w", candidate, err)
				}
				if len(secrets) == 0 {
					continue
				}
			}
			return fmt.Errorf("orphaned configuration: %q is missing while managed state %q exists; restore config.json before continuing", configPath, candidate)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect managed state %q: %w", statePath, err)
	}
	return nil
}

func rejectMissingTunnelCredentialState(root string, configData []byte, initialized bool) error {
	var cfg Config
	if err := configformat.Unmarshal(configformat.JSON, configData, &cfg); err != nil {
		return err
	}
	store := secretstore.New(root)
	for _, item := range []struct{ name, legacy string }{
		{tunnelRuntimeSecretName, cfg.Tunnel.APIKey},
		{tunnelAdminSecretName, cfg.Tunnel.Admin.Key},
	} {
		stored, err := store.Get(item.name)
		if err == nil {
			if item.legacy != "" && (item.legacy == stored || (item.legacy == secretFileMarker && !initialized)) {
				continue
			}
			return errors.New("tunnel credential metadata is missing while a credential remains; explicit recovery required")
		}
		if !errors.Is(err, secretstore.ErrNotFound) {
			return fmt.Errorf("inspect tunnel credential while metadata is missing: %w", err)
		}
		if item.legacy == secretFileMarker {
			return errors.New("tunnel credential metadata is missing while config references a stored credential; explicit recovery required")
		}
	}
	return nil
}

func ValidateExistingRootState(root string) error {
	root = filepath.Clean(strings.TrimSpace(root))
	if root == "." || root == "" {
		return errors.New("config root is required")
	}
	configPath := configformat.StructuredPath(root, "config")
	secretPath := configformat.StructuredPath(root, "tunnel")
	if err := rejectOrphanedConfigSave(configPath, secretPath); err != nil {
		return err
	}
	if _, _, err := readConfigFile(configPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("existing configuration %q is missing; restore config.json before continuing", configPath)
		}
		return fmt.Errorf("inspect existing configuration %q: %w", configPath, err)
	}
	return nil
}

func rejectUnsafeSecretDirectories(root string) error {
	for _, candidate := range []string{filepath.Join(root, "state"), filepath.Join(root, "state", "secrets")} {
		info, err := os.Lstat(candidate)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("inspect secret directory %q: %w", candidate, err)
		}
		if !info.IsDir() {
			return fmt.Errorf("secret directory path %q is not a directory", candidate)
		}
	}
	return nil
}

func requireConfigJSONObject(path string, data []byte) error {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(data, &root); err != nil {
		return fmt.Errorf("decode existing state %q: %w", path, err)
	}
	if root == nil {
		return fmt.Errorf("existing state %q must be a JSON object", path)
	}
	if err := rejectDuplicateJSONKeys(json.NewDecoder(bytes.NewReader(data))); err != nil {
		return fmt.Errorf("decode existing state %q: %w", path, err)
	}
	return nil
}

func rejectDuplicateJSONKeys(decoder *json.Decoder) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	switch token {
	case json.Delim('{'):
		seen := make(map[string]bool)
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return err
			}
			key := keyToken.(string)
			if seen[key] {
				return fmt.Errorf("duplicate JSON key %q", key)
			}
			seen[key] = true
			if err := rejectDuplicateJSONKeys(decoder); err != nil {
				return err
			}
		}
		_, err = decoder.Token()
	case json.Delim('['):
		for decoder.More() {
			if err := rejectDuplicateJSONKeys(decoder); err != nil {
				return err
			}
		}
		_, err = decoder.Token()
	}
	return err
}

func validatePersistedConfigState(path string, data []byte) error {
	if err := requireConfigJSONObject(path, data); err != nil {
		return err
	}
	if _, err := parseConfigGeneration(data); err != nil {
		return err
	}
	cfg := Default()
	if err := configformat.Unmarshal(configformat.JSON, data, &cfg); err != nil {
		return fmt.Errorf("decode existing configuration %q: %w", path, err)
	}
	if _, err := migrateLegacyNotificationConfig(data, &cfg); err != nil {
		return fmt.Errorf("validate existing notifications %q: %w", path, err)
	}
	if _, err := migrateLegacyHTTPConfig(data, &cfg); err != nil {
		return fmt.Errorf("validate existing HTTP configuration %q: %w", path, err)
	}
	if _, err := migrateLegacyExplainConfig(data, &cfg); err != nil {
		return fmt.Errorf("validate existing explain configuration %q: %w", path, err)
	}
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		return fmt.Errorf("validate existing shell configuration %q: %w", path, err)
	}
	return nil
}

func orphanedConfigPaths(root, secretPath string) []string {
	paths := []string{filepath.Join(root, ".cm-root"), filepath.Join(root, "config.json.pre-transports-v1.bak"), secretPath}
	for _, name := range []string{
		"config.yaml", "config.yml", "config.toml", "tunnel.yaml", "tunnel.yml", "tunnel.toml",
		"oauth.json", "upstream.json", "upstreams.json", "workspaces.json", "tui-state.json",
		".runtime-control.json", "executions.json", "background-deliveries.json",
		"telegram-topics.json", "telegram-approval-messages.json", "telegram-operation-messages.json",
		"tunnels", "workspaces", "llm", "instructions", "runtime", "executions", "background-deliveries",
	} {
		paths = append(paths, filepath.Join(root, name))
	}
	return paths
}

const secretFileMarker = "<secret-file>"

func mergeConfigData(path string, persisted, runtime Config) ([]byte, error) {
	overlayData, err := configformat.Marshal(configformat.JSON, persisted)
	if err != nil {
		return nil, err
	}
	overlay, err := configformat.DecodeGeneric(configformat.JSON, overlayData)
	if err != nil {
		return nil, err
	}
	overlayRoot, ok := overlay.(map[string]any)
	if !ok {
		return nil, errors.New("configuration must encode as an object")
	}
	tunnelOverlay := ensureGenericObject(ensureGenericObject(overlayRoot, "transports"), "openai")
	tunnelOverlay["id"] = persisted.Tunnel.ID
	tunnelOverlay["control_plane_base_url"] = persisted.Tunnel.ControlPlaneBaseURL
	tunnelOverlay["organization_id"] = persisted.Tunnel.OrganizationID

	var base any = map[string]any{}
	var previousGeneration int64
	existingData, _, readErr := readConfigFile(path)
	if readErr == nil {
		previousGeneration, err = parseConfigGeneration(existingData)
		if err != nil {
			return nil, err
		}
		if previousGeneration == math.MaxInt64 {
			return nil, errors.New("configuration generation exhausted; explicit recovery required")
		}
		base, err = configformat.DecodeGeneric(configformat.JSON, existingData)
		if err != nil {
			return nil, fmt.Errorf("decode existing configuration for merge: %w", err)
		}
	} else if !os.IsNotExist(readErr) {
		return nil, readErr
	}
	merged, ok := configformat.MergeGeneric(base, overlayRoot).(map[string]any)
	if !ok {
		return nil, errors.New("configuration must be an object")
	}
	// The content and generation share one atomic config.json replacement.
	// Higher-level mutation APIs hold the canonical cross-process lock before
	// loading or saving, so a completed generation cannot be reused.
	merged[configGenerationField] = previousGeneration + 1
	mergedTransports := ensureGenericObject(merged, "transports")
	if shellOverlay, ok := overlayRoot["shell"].(map[string]any); ok {
		shell := ensureGenericObject(merged, "shell")
		shell["execution"] = shellOverlay["execution"]
		shell["environment"] = shellOverlay["environment"]
		// Workspaces are an authoritative global map, not a recursive merge.
		// Dropped IDs must not survive into the next config.json.
		shell["workspaces"] = shellOverlay["workspaces"]
	}
	if existingRoot, ok := base.(map[string]any); ok {
		if readErr == nil {
			previous := Default()
			if err := json.Unmarshal(existingData, &previous); err != nil {
				return nil, err
			}
			if _, err := migrateLegacyHTTPConfig(existingData, &previous); err != nil {
				return nil, err
			}
			if _, err := migrateLegacyCloudflareConfig(existingData, &previous); err != nil {
				return nil, err
			}
			if _, err := migrateCloudflareManagedTokenEnvironment(&previous); err != nil {
				return nil, err
			}
			if _, legacyCloudflare := existingRoot["cloudflare"]; legacyCloudflare {
				previous.Integrations.Cloudflare.Auth = runtime.Integrations.Cloudflare.Auth
				if previous.Integrations.Cloudflare != runtime.Integrations.Cloudflare {
					return nil, errors.New("legacy cloudflare configuration differs from requested values; load and migrate before saving")
				}
			}
		}
		if legacyHTTP, ok := existingRoot["http"]; ok {
			mergedTransports["http"] = configformat.MergeGeneric(legacyHTTP, mergedTransports["http"])
		}
		if legacyTunnel, ok := existingRoot["tunnel"]; ok {
			mergedTransports["openai"] = configformat.MergeGeneric(legacyTunnel, mergedTransports["openai"])
		}
		integrations, _ := existingRoot["integrations"].(map[string]any)
		if legacyCloudflare, ok := integrations["cloudflare"]; ok {
			mergedTransports["cloudflare"] = configformat.MergeGeneric(legacyCloudflare, mergedTransports["cloudflare"])
		}
		if legacyCloudflare, ok := existingRoot["cloudflare"]; ok {
			mergedTransports["cloudflare"] = configformat.MergeGeneric(legacyCloudflare, mergedTransports["cloudflare"])
		}
		existingTunnel, _ := existingRoot["tunnel"].(map[string]any)
		mergedTunnel := ensureGenericObject(mergedTransports, "openai")
		if _, exists := existingTunnel["api_key"]; exists {
			delete(mergedTunnel, "api_key")
		}
	}
	if tunnelRoot, ok := mergedTransports["openai"].(map[string]any); ok {
		delete(tunnelRoot, "api_key")
		if admin, ok := tunnelRoot["admin"].(map[string]any); ok {
			delete(admin, "key")
			for _, field := range []string{"organization_id", "workspace_id", "tenant_id", "verified", "read_access", "manage_access"} {
				delete(admin, field)
			}
		}
	}
	delete(merged, "server")
	delete(merged, "admin")
	delete(merged, "auth")
	delete(merged, "cloudflare")
	delete(merged, "http")
	delete(merged, "tunnel")
	if integrations, ok := merged["integrations"].(map[string]any); ok {
		delete(integrations, "cloudflare")
	}
	// MergeGeneric preserves unknown fields from pre-retirement releases.
	// Remove only this retired HTTP namespace; transports.openai.admin is independent.
	if http, ok := mergedTransports["http"].(map[string]any); ok {
		delete(http, "admin")
	}
	if approvalObject, ok := merged["approval"].(map[string]any); ok {
		delete(approvalObject, "explain")
	}
	// MergeGeneric retains unrecognized old keys unless they are explicitly retired.
	if notifications, ok := merged["notifications"].(map[string]any); ok {
		for _, name := range []string{"approval", "completion", "background_job"} {
			if group, ok := notifications[name].(map[string]any); ok {
				delete(group, "desktop_enabled")
				delete(group, "telegram_enabled")
			}
		}
	}
	return configformat.EncodeGeneric(configformat.JSON, merged)
}

func ensureGenericObject(root map[string]any, key string) map[string]any {
	if current, ok := root[key].(map[string]any); ok {
		return current
	}
	current := map[string]any{}
	root[key] = current
	return current
}

type fileSnapshot struct {
	exists bool
	data   []byte
	mode   os.FileMode
}

func snapshotFile(path string) (fileSnapshot, error) {
	data, mode, err := readConfigFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fileSnapshot{}, nil
		}
		return fileSnapshot{}, err
	}
	return fileSnapshot{exists: true, data: data, mode: mode}, nil
}

func restoreSnapshot(path string, snapshot fileSnapshot) error {
	if !snapshot.exists {
		return removeConfigFile(path)
	}
	return writeConfigFile(path, snapshot.data, snapshot.mode)
}

func restoreSnapshotIfUnchanged(path string, snapshot fileSnapshot, expected []byte) error {
	current, mode, err := readConfigFile(path)
	if err != nil {
		return fmt.Errorf("refuse configuration rollback without verifying current state %q: %w", path, err)
	}
	if !configFileModeMatchesAtomicWrite(mode) || !bytes.Equal(current, expected) {
		return fmt.Errorf("refuse configuration rollback: %q changed since save", path)
	}
	return restoreSnapshot(path, snapshot)
}

type tunnelCredentialSnapshot struct {
	name   string
	value  string
	exists bool
}

func snapshotTunnelCredentials(root string) ([]tunnelCredentialSnapshot, error) {
	store := secretstore.New(root)
	result := make([]tunnelCredentialSnapshot, 0, 2)
	for _, name := range []string{tunnelRuntimeSecretName, tunnelAdminSecretName} {
		value, err := store.Get(name)
		if err != nil && !errors.Is(err, secretstore.ErrNotFound) {
			return nil, fmt.Errorf("snapshot tunnel credential %s: %w", name, err)
		}
		result = append(result, tunnelCredentialSnapshot{name: name, value: value, exists: err == nil})
	}
	return result, nil
}

func rollbackFailedConfigSave(configPath, secretPath string, configSnapshot, secretSnapshot fileSnapshot, credentials []tunnelCredentialSnapshot, proposed tunnel.Config, expectedConfig []byte) error {
	expectedTunnel, err := snapshotFile(secretPath)
	return rollbackConfigSave(configPath, secretPath, configSnapshot, secretSnapshot, expectedTunnel, err, credentials, proposed, expectedConfig)
}

func rollbackConfigSave(configPath, secretPath string, configSnapshot, secretSnapshot, expectedTunnel fileSnapshot, expectedTunnelErr error, credentials []tunnelCredentialSnapshot, proposed tunnel.Config, expectedConfig []byte) error {
	marker := filepath.Join(filepath.Dir(configPath), configRecoveryMarker)
	if err := writeConfigFile(marker, []byte("explicit recovery required\n"), 0600); err != nil {
		return fmt.Errorf("cannot fence incomplete configuration save: %w", err)
	}
	if expectedTunnelErr != nil {
		return fmt.Errorf("refuse tunnel rollback without inspecting proposed state: %w", expectedTunnelErr)
	}
	configNow, err := snapshotFile(configPath)
	if err != nil || !configNow.exists || !configFileModeMatchesAtomicWrite(configNow.mode) || !bytes.Equal(configNow.data, expectedConfig) {
		return errors.Join(errors.New("refuse configuration rollback: config changed since save"), err)
	}
	current, err := snapshotFile(secretPath)
	if err != nil {
		return fmt.Errorf("refuse tunnel rollback without inspecting current state: %w", err)
	}
	if !sameFileSnapshot(current, expectedTunnel) || !tunnelRollbackMatchesProposal(secretSnapshot, current, credentials, proposed) {
		if sameFileSnapshot(current, expectedTunnel) && tunnelKnownFieldsUnchanged(secretSnapshot, current) {
			latestCredentials, readErr := snapshotTunnelCredentials(filepath.Dir(configPath))
			if readErr == nil && len(latestCredentials) == len(credentials) {
				unchanged := true
				for i, original := range credentials {
					unchanged = unchanged && latestCredentials[i] == original
				}
				if unchanged {
					if err := restoreSnapshotIfUnchanged(configPath, configSnapshot, expectedConfig); err != nil {
						return errors.Join(errors.New("refuse tunnel rollback: metadata changed outside the attempted save"), err)
					}
				}
			}
		}
		return errors.New("refuse tunnel rollback: metadata changed outside the attempted save; explicit recovery required")
	}
	store := secretstore.New(filepath.Dir(configPath))
	changes := make([]secretstore.Mutation, 0, len(credentials))
	for _, original := range credentials {
		value, err := store.Get(original.name)
		if err != nil && !errors.Is(err, secretstore.ErrNotFound) {
			return fmt.Errorf("refuse credential rollback without inspecting %s: %w", original.name, err)
		}
		if (err == nil) == original.exists && value == original.value {
			continue
		}
		intended := proposed.APIKey
		if original.name == tunnelAdminSecretName {
			intended = proposed.Admin.Key
		}
		if (err == nil && value != intended) || (errors.Is(err, secretstore.ErrNotFound) && intended != "") {
			return fmt.Errorf("refuse credential rollback: %s changed outside the attempted save", original.name)
		}
		change := secretstore.Mutation{Name: original.name, Operation: secretstore.MutationClear}
		if original.exists {
			change.Operation = secretstore.MutationSet
			change.Value = original.value
		}
		changes = append(changes, change)
	}
	if err := store.ApplyMutations(changes); err != nil {
		return fmt.Errorf("restore tunnel credential snapshot: %w", err)
	}
	latest, err := snapshotFile(secretPath)
	if err != nil || !sameFileSnapshot(latest, current) {
		return errors.Join(errors.New("refuse tunnel rollback: metadata changed during compensation"), err)
	}
	if !sameFileSnapshot(current, secretSnapshot) {
		if err := restoreSnapshot(secretPath, secretSnapshot); err != nil {
			return fmt.Errorf("restore tunnel metadata snapshot: %w", err)
		}
	}
	if err := restoreSnapshotIfUnchanged(configPath, configSnapshot, expectedConfig); err != nil {
		return err
	}
	return removeConfigFile(marker)
}

func sameFileSnapshot(a, b fileSnapshot) bool {
	return a.exists == b.exists && (!a.exists || (a.mode == b.mode && bytes.Equal(a.data, b.data)))
}

func tunnelRollbackMatchesProposal(before, current fileSnapshot, credentials []tunnelCredentialSnapshot, proposed tunnel.Config) bool {
	if sameFileSnapshot(before, current) {
		return true
	}
	if !tunnelRollbackOnlyKnownFields(before, current) {
		return false
	}
	var old, now map[string]json.RawMessage
	if before.exists && json.Unmarshal(before.data, &old) != nil {
		return false
	}
	if current.exists && json.Unmarshal(current.data, &now) != nil {
		return false
	}
	configured := map[string]bool{}
	for _, original := range credentials {
		configured[original.name] = original.exists
	}
	check := func(key string, value any) bool {
		if bytes.Equal(old[key], now[key]) {
			return true
		}
		want, err := json.Marshal(value)
		return err == nil && (bytes.Equal(now[key], want) || (len(now[key]) == 0 && (bytes.Equal(want, []byte("false")) || bytes.Equal(want, []byte(`""`)))))
	}
	if !check("version", tunnelSecretVersion) ||
		!check("runtime_key_configured", configured[tunnelRuntimeSecretName] || proposed.APIKey != "") {
		return false
	}
	if !bytes.Equal(old["api_key"], now["api_key"]) {
		want := ""
		if configured[tunnelRuntimeSecretName] || proposed.APIKey != "" {
			want = secretFileMarker
		}
		if !check("api_key", want) {
			return false
		}
	}
	var oldAdmin, nowAdmin map[string]json.RawMessage
	if len(old["admin"]) > 0 && json.Unmarshal(old["admin"], &oldAdmin) != nil {
		return false
	}
	if len(now["admin"]) > 0 && json.Unmarshal(now["admin"], &nowAdmin) != nil {
		return false
	}
	checkAdmin := func(key string, value any) bool {
		if bytes.Equal(oldAdmin[key], nowAdmin[key]) {
			return true
		}
		want, err := json.Marshal(value)
		return err == nil && (bytes.Equal(nowAdmin[key], want) || (len(nowAdmin[key]) == 0 && (bytes.Equal(want, []byte("false")) || bytes.Equal(want, []byte(`""`)))))
	}
	return checkAdmin("key_configured", configured[tunnelAdminSecretName] || proposed.Admin.Key != "") &&
		checkAdmin("enabled", tunnel.AdminEnabled(proposed)) &&
		checkAdmin("organization_id", proposed.Admin.OrganizationID) &&
		checkAdmin("workspace_id", proposed.Admin.WorkspaceID) &&
		checkAdmin("tenant_id", proposed.Admin.TenantID) &&
		checkAdmin("verified", proposed.Admin.Verified) &&
		checkAdmin("read_access", proposed.Admin.ReadAccess) &&
		checkAdmin("manage_access", proposed.Admin.ManageAccess)
}

func tunnelKnownFieldsUnchanged(before, current fileSnapshot) bool {
	var old, now map[string]json.RawMessage
	if before.exists && json.Unmarshal(before.data, &old) != nil {
		return false
	}
	if current.exists && json.Unmarshal(current.data, &now) != nil {
		return false
	}
	for _, key := range []string{"version", "runtime_key_configured", "api_key"} {
		if !bytes.Equal(old[key], now[key]) {
			return false
		}
	}
	var oldAdmin, nowAdmin map[string]json.RawMessage
	if len(old["admin"]) > 0 && json.Unmarshal(old["admin"], &oldAdmin) != nil {
		return false
	}
	if len(now["admin"]) > 0 && json.Unmarshal(now["admin"], &nowAdmin) != nil {
		return false
	}
	for _, key := range []string{"key_configured", "enabled", "organization_id", "workspace_id", "tenant_id", "verified", "read_access", "manage_access"} {
		if !bytes.Equal(oldAdmin[key], nowAdmin[key]) {
			return false
		}
	}
	return true
}

func tunnelRollbackOnlyKnownFields(before, current fileSnapshot) bool {
	var previous, next map[string]json.RawMessage
	if before.exists && json.Unmarshal(before.data, &previous) != nil {
		return false
	}
	if current.exists && json.Unmarshal(current.data, &next) != nil {
		return false
	}
	if (before.exists && previous == nil) || (current.exists && next == nil) {
		return false
	}
	if !onlyKnownTunnelFieldsChanged(previous, next, map[string]bool{"version": true, "runtime_key_configured": true, "api_key": true, "admin": true}) {
		return false
	}
	var previousAdmin, nextAdmin map[string]json.RawMessage
	if len(previous["admin"]) > 0 && json.Unmarshal(previous["admin"], &previousAdmin) != nil {
		return false
	}
	if len(next["admin"]) > 0 && json.Unmarshal(next["admin"], &nextAdmin) != nil {
		return false
	}
	return onlyKnownTunnelFieldsChanged(previousAdmin, nextAdmin, map[string]bool{
		"key_configured": true, "enabled": true, "organization_id": true,
		"workspace_id": true, "tenant_id": true, "verified": true,
		"read_access": true, "manage_access": true,
	})
}

func onlyKnownTunnelFieldsChanged(before, next map[string]json.RawMessage, known map[string]bool) bool {
	for key, value := range before {
		if !known[key] && !bytes.Equal(value, next[key]) {
			return false
		}
	}
	for key, value := range next {
		if !known[key] && !bytes.Equal(value, before[key]) {
			return false
		}
	}
	return true
}
