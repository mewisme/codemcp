package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/integrations/caveman"
	"go.mewis.me/codemcp/internal/integrations/fanout"
	"go.mewis.me/codemcp/internal/integrations/ponytail"
	"go.mewis.me/codemcp/internal/tunnel"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func Validate(cfg Config) error {
	if err := ValidateMCPTransports(cfg); err != nil {
		return err
	}
	if cfg.Agent.DefaultBackend != strings.TrimSpace(cfg.Agent.DefaultBackend) {
		return errors.New("agent.default_backend must not contain leading or trailing whitespace")
	}
	if _, err := managedagent.NormalizeBackendID(cfg.Agent.DefaultBackend); err != nil {
		return fmt.Errorf("agent.default_backend: %w", err)
	}
	if cfg.Agent.MaxParallel < 1 || cfg.Agent.MaxParallel > managedagent.MaxParallelLimit {
		return fmt.Errorf("agent.max_parallel must be between 1 and %d: %d", managedagent.MaxParallelLimit, cfg.Agent.MaxParallel)
	}
	for _, id := range cfg.Telegram.AllowedUserIDs {
		if id <= 0 {
			return fmt.Errorf("telegram allowed user IDs must be positive: %d", id)
		}
	}
	if cfg.HTTP.MCP.Port < 1 || cfg.HTTP.MCP.Port > 65535 {
		return fmt.Errorf("transports.http.mcp.port must be between 1 and 65535: %d", cfg.HTTP.MCP.Port)
	}
	if err := ValidateCloudflare(cfg); err != nil {
		return err
	}
	if _, err := NormalizeAllowDirs(cfg.Permissions.AllowDirs); err != nil {
		return err
	}
	if _, err := NormalizeShellPath(cfg.Shell.Path); err != nil {
		return err
	}
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		return err
	}
	if _, ok := ponytail.NormalizeRuntimeMode(cfg.Integrations.Ponytail.Mode); !ok {
		return fmt.Errorf("integrations.ponytail.mode must be lite, full, or ultra: %q", cfg.Integrations.Ponytail.Mode)
	}
	if _, ok := caveman.NormalizeRuntimeMode(cfg.Integrations.Caveman.Mode); !ok {
		return fmt.Errorf("integrations.caveman.mode must be lite, full, ultra, wenyan-lite, wenyan-full, or wenyan-ultra: %q", cfg.Integrations.Caveman.Mode)
	}
	if _, ok := fanout.NormalizeRuntimeMode(cfg.Integrations.Fanout.Mode); !ok {
		return fmt.Errorf("integrations.fanout.mode must be auto, conservative, or aggressive: %q", cfg.Integrations.Fanout.Mode)
	}
	if path := cfg.Integrations.RTK.Path; path != "" {
		if path != strings.TrimSpace(path) {
			return errors.New("integrations.rtk.path must not contain leading or trailing whitespace")
		}
		if !filepath.IsAbs(path) {
			return fmt.Errorf("integrations.rtk.path must be absolute: %q", path)
		}
	}
	if path := cfg.Integrations.CodeGraph.Path; path != "" {
		if path != strings.TrimSpace(path) {
			return errors.New("integrations.codegraph.path must not contain leading or trailing whitespace")
		}
		if !filepath.IsAbs(path) {
			return fmt.Errorf("integrations.codegraph.path must be absolute: %q", path)
		}
	}
	if path := cfg.Integrations.Browser.Path; path != "" {
		if path != strings.TrimSpace(path) {
			return errors.New("integrations.browser.path must not contain leading or trailing whitespace")
		}
		if !filepath.IsAbs(path) && !looksLikeWindowsAbsolutePath(path) {
			return fmt.Errorf("integrations.browser.path must be an absolute native or Windows path: %q", path)
		}
	}
	if len(cfg.Integrations.ChatGPTWeb.ConnectorName) == 0 {
		return errors.New("integrations.chatgpt_web.connector_name must contain at least one connector")
	}
	for _, name := range cfg.Integrations.ChatGPTWeb.ConnectorName {
		if strings.TrimSpace(name) == "" || name != strings.TrimSpace(name) {
			return errors.New("integrations.chatgpt_web.connector_name entries must be non-empty without leading or trailing whitespace")
		}
	}
	if strings.TrimSpace(cfg.Integrations.TypeSafe.Model) == "" {
		return errors.New("integrations.typesafe.model must not be empty")
	}
	if cfg.Integrations.TypeSafe.TimeoutMS < 100 || cfg.Integrations.TypeSafe.TimeoutMS > 30000 {
		return fmt.Errorf("integrations.typesafe.timeout_ms must be between 100 and 30000: %d", cfg.Integrations.TypeSafe.TimeoutMS)
	}
	semanticApproval := cfg.Approval.Semantic
	if strings.TrimSpace(semanticApproval.Provider) == "" {
		return errors.New("approval.semantic.provider must not be empty")
	}
	if semanticApproval.TimeoutMS < 100 || semanticApproval.TimeoutMS > 10000 {
		return fmt.Errorf("approval.semantic.timeout_ms must be between 100 and 10000: %d", semanticApproval.TimeoutMS)
	}
	if semanticApproval.MinimumConfidence < 0 || semanticApproval.MinimumConfidence > 1 {
		return fmt.Errorf("approval.semantic.minimum_confidence must be between 0 and 1: %v", semanticApproval.MinimumConfidence)
	}
	if semanticApproval.FailMode != "require_approval" && semanticApproval.FailMode != "deny" {
		return errors.New("approval.semantic.fail_mode must be require_approval or deny")
	}
	for name, action := range map[string]string{
		"low_action": semanticApproval.LowAction, "medium_action": semanticApproval.MediumAction,
		"high_action": semanticApproval.HighAction, "critical_action": semanticApproval.CriticalAction,
	} {
		if action != "allow" && action != "require_approval" && action != "deny" {
			return fmt.Errorf("approval.semantic.%s must be allow, require_approval, or deny", name)
		}
	}
	switch cfg.Explain.Mode {
	case ExplainOff, ExplainManual, ExplainAuto:
	default:
		return fmt.Errorf("explain.mode must be off, manual, or auto: %q", cfg.Explain.Mode)
	}
	exposure := NormalizeExposure(cfg.HTTP.Exposure)
	switch exposure.Mode {
	case ExposureNone, ExposureAll, ExposureWildcard:
		if len(cfg.HTTP.Exposure.Interfaces) != 0 {
			return errors.New("transports.http.exposure.interfaces must be empty unless mode is interfaces")
		}
	case ExposureInterfaces:
		if len(exposure.Interfaces) == 0 {
			return errors.New("transports.http.exposure.mode=interfaces requires at least one interface")
		}
	default:
		return fmt.Errorf("transports.http.exposure.mode must be none, all, 0.0.0.0, or interfaces: %q", cfg.HTTP.Exposure.Mode)
	}
	mcpUnauthenticated := cfg.HTTP.MCP.Enabled && !cfg.HTTP.MCP.Auth.Enabled
	if mcpUnauthenticated {
		if !cfg.HTTP.Security.AllowUnauthenticatedLoopback {
			return diagnostic.New("HTTP authentication acknowledgement required",
				"disabling authentication on an enabled HTTP endpoint requires transports.http.security.allow_unauthenticated_loopback=true",
				[]string{
					"This acknowledgement is only valid with transports.http.exposure.mode=none.",
					"WARNING: Unauthenticated loopback access permits other local processes to connect; prefer keeping MCP authentication enabled.",
				},
				[]diagnostic.Action{
					{Title: "Limit HTTP access to loopback", Command: "cm transport http exposure mode none"},
					{Title: "Acknowledge trusted local access", Command: "cm config set transports.http.security.allow_unauthenticated_loopback true"},
					{Title: "Retry disabling loopback MCP authentication", Command: "cm transport http auth disable"},
				})
		}
		if exposure.Mode != ExposureNone {
			return diagnostic.New("Unauthenticated network exposure is prohibited",
				"unauthenticated HTTP endpoints require transports.http.exposure.mode=none (loopback only)",
				[]string{"Network exposure cannot be combined with disabled authentication."},
				[]diagnostic.Action{{Title: "Restrict HTTP access to loopback", Command: "cm transport http exposure mode none"}})
		}
	}
	if exposure.Mode != ExposureNone && cfg.HTTP.MCP.Enabled {
		if !cfg.HTTP.Security.AllowInsecure {
			return diagnostic.New("Non-loopback HTTP requires explicit insecure transport acknowledgement",
				"non-loopback HTTP exposure requires transports.http.security.allow_insecure=true",
				[]string{
					"Prefer Secure MCP Tunnel or a TLS reverse proxy instead of cleartext HTTP.",
					"WARNING: Allowing non-loopback cleartext HTTP exposes bearer tokens and requests to network observers; use only on a trusted, encrypted network.",
				},
				[]diagnostic.Action{
					{Title: "Recommended: restore loopback-only exposure", Command: "cm transport http exposure mode none"},
					{Title: "Only for a trusted network: acknowledge insecure HTTP", Command: "cm config set transports.http.security.allow_insecure true"},
				})
		}
		if cfg.HTTP.MCP.Enabled && (!cfg.HTTP.MCP.Auth.Enabled || cfg.HTTP.MCP.Auth.TokenHash == "") {
			return diagnostic.New("Network HTTP authentication credential required",
				"non-loopback HTTP exposure requires transports.http.mcp.auth.enabled=true and transports.http.mcp.auth.token_configured=true",
				[]string{"Non-loopback HTTP requires enabled authentication and a generated bearer token. Legacy selector cm auth mcp create remains supported."},
				[]diagnostic.Action{
					{Title: "Create or rotate the HTTP MCP credential", Command: "cm transport http auth rotate"},
					{Title: "Enable HTTP MCP authentication", Command: "cm transport http auth enable"},
				})
		}
	}
	if cfg.HTTP.MCP.Enabled && cfg.HTTP.MCP.Auth.Enabled && cfg.HTTP.MCP.Auth.TokenHash == "" {
		return diagnostic.New("HTTP MCP authentication credential required",
			"transports.http.mcp.auth.enabled=true requires a configured MCP token (transports.http.mcp.auth.token_configured=false)",
			[]string{"Generate a credential through the token manager; legacy selector cm auth mcp create remains supported."},
			[]diagnostic.Action{{Title: "Create or rotate the HTTP MCP credential", Command: "cm transport http auth create"}})
	}
	if err := tunnel.ValidateConfig(cfg.Tunnel); err != nil {
		return err
	}
	return nil
}

var shellEnvironmentNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var shellHostReferencePattern = regexp.MustCompile(`\$\{([^}]*)\}`)

func (value ShellConfig) Effective() ShellConfig {
	if value.Execution.Mode == "" {
		value.Execution.Mode = ShellExecutionSandbox
	}
	return value
}

func ValidateShellConfig(value ShellConfig) error {
	value = value.Effective()
	switch value.Execution.Mode {
	case ShellExecutionSandbox, ShellExecutionHost:
	default:
		return errors.New("shell.execution.mode must be sandbox or host")
	}
	for _, entry := range value.Path {
		if strings.TrimSpace(entry) == "" || strings.ContainsRune(entry, 0) {
			return errors.New("shell.path contains an invalid entry")
		}
	}
	if _, err := NormalizeShellPath(value.Path); err != nil {
		return err
	}
	if err := ValidateShellEnvironment(value.Environment); err != nil {
		return err
	}
	base := value
	base.Workspaces = nil
	ids := make([]string, 0, len(value.Workspaces))
	for id := range value.Workspaces {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if workspacestate.ValidateIdentityID(id) != nil {
			return fmt.Errorf("shell.workspaces contains invalid canonical workspace ID %q", id)
		}
		if _, err := ApplyShellConfigOverlay(base, value.Workspaces[id].ToShellConfig()); err != nil {
			return fmt.Errorf("shell.workspaces[%s]: %w", id, err)
		}
	}
	return nil
}

// EffectiveShellConfigForWorkspace resolves an operator-owned global overlay.
// Callers must supply a canonical workspace ID and only trusted global config,
// never workspace-local settings. Returned policy owns all mutable data.
func EffectiveShellConfigForWorkspace(global ShellConfig, workspaceID string) (ShellConfig, error) {
	if workspacestate.ValidateIdentityID(workspaceID) != nil {
		return ShellConfig{}, fmt.Errorf("invalid canonical shell workspace ID %q", workspaceID)
	}
	if err := ValidateShellConfig(global); err != nil {
		return ShellConfig{}, err
	}
	base := global
	base.Workspaces = nil
	if overlay, ok := global.Workspaces[workspaceID]; ok {
		return ApplyShellConfigOverlay(base, overlay.ToShellConfig())
	}
	return cloneShellConfig(base), nil
}

func ApplyShellConfigOverlay(base, overlay ShellConfig) (ShellConfig, error) {
	if len(overlay.Workspaces) != 0 {
		return ShellConfig{}, errors.New("shell overlay cannot contain nested workspace policies")
	}
	if err := ValidateShellConfig(base); err != nil {
		return ShellConfig{}, err
	}
	base.Workspaces = nil
	result := cloneConfig(Config{Shell: base}).Shell
	if result.Execution.Mode == "" {
		result.Execution.Mode = ShellExecutionSandbox
	}
	if overlay.Execution.Mode != "" {
		if result.Execution.Mode == ShellExecutionSandbox && overlay.Execution.Mode != ShellExecutionSandbox {
			return ShellConfig{}, errors.New("shell.execution.mode overlay cannot elevate sandbox to host")
		}
		result.Execution.Mode = overlay.Execution.Mode
	}
	if overlay.Environment.Inherit != "" {
		if !shellInheritanceWithinCeiling(result.Environment, overlay.Environment) {
			return ShellConfig{}, errors.New("shell.environment.inherit overlay exceeds global inheritance ceiling")
		}
		result.Environment.Inherit = overlay.Environment.Inherit
	}
	if overlay.Environment.Names != nil {
		result.Environment.Names = append([]string{}, overlay.Environment.Names...)
	} else if result.Environment.Inherit != ShellEnvironmentInheritSelected {
		result.Environment.Names = nil
	}
	if result.Environment.Inherit == ShellEnvironmentInheritSelected {
		for _, name := range result.Environment.Names {
			if !shellHostNameWithinCeiling(base.Environment, name) {
				return ShellConfig{}, errors.New("shell.environment.names overlay exceeds global inheritance ceiling")
			}
		}
	}
	if overlay.Environment.Set != nil {
		if result.Environment.Set == nil {
			result.Environment.Set = make(map[string]string)
		}
		for name, value := range overlay.Environment.Set {
			for original := range result.Environment.Set {
				if strings.EqualFold(name, original) {
					return ShellConfig{}, errors.New("shell.environment.set overlay cannot replace a global assignment")
				}
			}
			if !shellReferencesWithinCeiling(base.Environment, value) {
				return ShellConfig{}, errors.New("shell.environment.set overlay references a host name beyond global inheritance ceiling")
			}
			result.Environment.Set[name] = value
		}
	}
	for _, entry := range append(append([]string{}, overlay.Environment.PathPrepend...), overlay.Environment.PathAppend...) {
		if !shellReferencesWithinCeiling(base.Environment, entry) {
			return ShellConfig{}, errors.New("shell.environment.path overlay references a host name beyond global inheritance ceiling")
		}
	}
	for _, name := range overlay.Environment.Unset {
		found := false
		for _, previous := range result.Environment.Unset {
			found = found || strings.EqualFold(name, previous)
		}
		if !found {
			result.Environment.Unset = append(result.Environment.Unset, name)
		}
	}
	result.Environment.PathPrepend = append(append([]string{}, overlay.Environment.PathPrepend...), result.Environment.PathPrepend...)
	result.Environment.PathAppend = append(result.Environment.PathAppend, overlay.Environment.PathAppend...)
	result.Path = append(append([]string{}, overlay.Path...), result.Path...)
	if err := ValidateShellConfig(result); err != nil {
		return ShellConfig{}, err
	}
	if _, err := NormalizeShellPath(result.Path); err != nil {
		return ShellConfig{}, err
	}
	return result, nil
}

func shellReferencesWithinCeiling(base ShellEnvironmentConfig, value string) bool {
	for _, match := range shellHostReferencePattern.FindAllStringSubmatch(value, -1) {
		if !shellHostNameWithinCeiling(base, match[1]) {
			return false
		}
	}
	return true
}

func shellInheritanceWithinCeiling(base, overlay ShellEnvironmentConfig) bool {
	if overlay.Inherit == ShellEnvironmentInheritNone {
		return true
	}
	if base.Inherit == ShellEnvironmentInheritAll {
		return true
	}
	if base.Inherit == ShellEnvironmentInheritNone || overlay.Inherit != ShellEnvironmentInheritSelected {
		return false
	}
	for _, name := range overlay.Names {
		if !shellHostNameWithinCeiling(base, name) {
			return false
		}
	}
	return true
}

func shellHostNameWithinCeiling(base ShellEnvironmentConfig, name string) bool {
	for _, removed := range base.Unset {
		if strings.EqualFold(removed, name) {
			return false
		}
	}
	if base.Inherit == ShellEnvironmentInheritAll {
		return true
	}
	if base.Inherit == ShellEnvironmentInheritNone {
		return false
	}
	for _, permitted := range base.Names {
		if strings.EqualFold(permitted, name) {
			return true
		}
	}
	return false
}

func ValidateShellEnvironment(value ShellEnvironmentConfig) error {
	if value.Inherit == "" {
		value.Inherit = ShellEnvironmentInheritAll
	}
	switch value.Inherit {
	case ShellEnvironmentInheritAll, ShellEnvironmentInheritNone:
		if len(value.Names) != 0 {
			return errors.New("shell.environment.names requires selected inheritance")
		}
	case ShellEnvironmentInheritSelected:
		if len(value.Names) == 0 {
			return errors.New("shell.environment.names is required for selected inheritance")
		}
	default:
		return errors.New("shell.environment.inherit must be all, none, or selected")
	}
	if err := validateShellEnvironmentNames("names", value.Names); err != nil {
		return err
	}
	if err := validateShellEnvironmentNames("unset", value.Unset); err != nil {
		return err
	}
	seen := make(map[string]bool, len(value.Set))
	for name, raw := range value.Set {
		if err := validateShellEnvironmentName(name); err != nil {
			return fmt.Errorf("shell.environment.set: %w", err)
		}
		if reservedShellEnvironmentName(name) {
			return fmt.Errorf("shell.environment.set: reserved environment variable %q", name)
		}
		folded := strings.ToUpper(name)
		if seen[folded] {
			return fmt.Errorf("shell.environment.set: duplicate environment name %q", name)
		}
		seen[folded] = true
		if err := validateShellEnvironmentTemplate(raw); err != nil {
			return fmt.Errorf("shell.environment.set[%s]: %w", name, err)
		}
	}
	for _, name := range value.Unset {
		if reservedShellEnvironmentName(name) {
			return fmt.Errorf("shell.environment.unset: reserved environment variable %q", name)
		}
		if seen[strings.ToUpper(name)] {
			return fmt.Errorf("shell.environment.set and unset conflict on %q", name)
		}
	}
	for _, entry := range []struct {
		name   string
		values []string
	}{{"path_prepend", value.PathPrepend}, {"path_append", value.PathAppend}} {
		for _, path := range entry.values {
			if path == "" || path != strings.TrimSpace(path) {
				return fmt.Errorf("shell.environment.%s contains an empty or padded path", entry.name)
			}
			if err := validateShellEnvironmentTemplate(path); err != nil {
				return fmt.Errorf("shell.environment.%s: %w", entry.name, err)
			}
		}
	}
	return nil
}

func validateShellEnvironmentNames(field string, names []string) error {
	seen := map[string]bool{}
	for _, name := range names {
		if err := validateShellEnvironmentName(name); err != nil {
			return fmt.Errorf("shell.environment.%s: %w", field, err)
		}
		if field == "names" && reservedShellEnvironmentName(name) {
			return fmt.Errorf("shell.environment.names: reserved environment variable %q", name)
		}
		folded := strings.ToUpper(name)
		if seen[folded] {
			return fmt.Errorf("shell.environment.%s: duplicate environment name %q", field, name)
		}
		seen[folded] = true
	}
	return nil
}

func validateShellEnvironmentName(name string) error {
	if !shellEnvironmentNamePattern.MatchString(name) {
		return errors.New("invalid environment variable name")
	}
	return nil
}

func reservedShellEnvironmentName(name string) bool {
	name = strings.ToUpper(name)
	if strings.HasPrefix(name, "CM_") || strings.HasPrefix(name, "CODEMCP_") {
		return true
	}
	switch name {
	case "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
		"TMPDIR", "TMP", "TEMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
		"GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "NPM_CONFIG_USERCONFIG":
		return true
	}
	return false
}

func validateShellEnvironmentTemplate(raw string) error {
	if strings.IndexFunc(raw, func(char rune) bool { return char < 0x20 || char == 0x7f }) >= 0 {
		return errors.New("environment template contains control characters")
	}
	for _, match := range shellHostReferencePattern.FindAllStringSubmatch(raw, -1) {
		if err := validateShellEnvironmentName(match[1]); err != nil {
			return errors.New("invalid host environment reference")
		}
		if reservedShellEnvironmentName(match[1]) {
			return fmt.Errorf("reserved host variable %q cannot be referenced", match[1])
		}
	}
	if strings.Contains(raw, "${") {
		remaining := shellHostReferencePattern.ReplaceAllString(raw, "")
		if strings.Contains(remaining, "${") {
			return errors.New("invalid host environment reference")
		}
	}
	return nil
}

func looksLikeWindowsAbsolutePath(value string) bool {
	value = strings.TrimSpace(value)
	return len(value) >= 3 &&
		((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) &&
		value[1] == ':' && (value[2] == '\\' || value[2] == '/')
}

func UnauthenticatedLoopbackActive(cfg Config) bool {
	if !cfg.HTTP.Security.AllowUnauthenticatedLoopback {
		return false
	}
	return cfg.HTTP.MCP.Enabled && !cfg.HTTP.MCP.Auth.Enabled
}

func UnauthenticatedLoopbackWarning() string {
	return "WARNING: unauthenticated loopback is active — MCP HTTP accepts requests without credentials on loopback; re-enable authentication as soon as practical"
}

func CleartextHTTPActive(cfg Config) bool {
	return NormalizeExposure(cfg.HTTP.Exposure).Mode != ExposureNone
}

func CleartextHTTPWarning() string {
	return "WARNING: transports.http.exposure.mode is not none — bearer tokens and request contents travel on cleartext HTTP; CodeMCP has no built-in TLS (prefer Secure MCP Tunnel, a TLS reverse proxy, or a trusted/encrypted network)"
}

func SecurityWarnings(cfg Config) []string {
	warnings := []string{}
	if UnauthenticatedLoopbackActive(cfg) {
		warnings = append(warnings, UnauthenticatedLoopbackWarning())
	}
	if CleartextHTTPActive(cfg) {
		warnings = append(warnings, CleartextHTTPWarning())
	}
	return warnings
}

func ValidateMCPTransports(cfg Config) error {
	// Local IPC remains available without exposing an MCP network endpoint.
	return nil
}

func NormalizeShellPath(values []string) ([]string, error) {
	seen := map[string]struct{}{}
	result := make([]string, 0, len(values))
	for _, value := range values {
		path := strings.TrimSpace(value)
		if path == "" {
			continue
		}
		if !filepath.IsAbs(path) {
			return nil, fmt.Errorf("shell path must be absolute: %q", value)
		}
		path = filepath.Clean(path)
		key := path
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		result = append(result, path)
	}
	return result, nil
}

func NormalizeAllowDirs(values []string) ([]string, error) {
	seen := map[string]struct{}{}
	result := make([]string, 0, len(values))
	for _, value := range values {
		path := strings.TrimSpace(value)
		if path == "" || !filepath.IsAbs(path) {
			return nil, fmt.Errorf("permissions allow dir must be an absolute path: %q", value)
		}
		info, err := os.Stat(path)
		if err != nil {
			return nil, fmt.Errorf("permissions allow dir %s: %w", path, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("permissions allow dir is not a directory: %s", path)
		}
		canonical, err := filepath.EvalSymlinks(path)
		if err != nil {
			return nil, fmt.Errorf("permissions allow dir %s: %w", path, err)
		}
		canonical = filepath.Clean(canonical)
		if _, exists := seen[canonical]; exists {
			return nil, fmt.Errorf("duplicate permissions allow dir: %s", canonical)
		}
		seen[canonical] = struct{}{}
		result = append(result, canonical)
	}
	sort.Strings(result)
	return result, nil
}
