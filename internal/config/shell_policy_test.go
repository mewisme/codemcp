package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestShellPolicyDefaultsAndLegacyRoundTrip(t *testing.T) {
	cfg := Default()
	if cfg.Shell.Execution.Mode != ShellExecutionSandbox || cfg.Shell.Environment.Inherit != "" {
		t.Fatalf("unsafe shell defaults: %#v", cfg.Shell)
	}
	data := []byte(`{"shell":{"path":["/usr/local/bin"]}}`)
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Shell.Execution.Mode != ShellExecutionSandbox || cfg.Shell.Environment.Inherit != "" || len(cfg.Shell.Path) != 1 {
		t.Fatalf("legacy shell configuration lost defaults: %#v", cfg.Shell)
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	t.Setenv("SDK_HOME", "host-only-credential-value")
	root := t.TempDir()
	cfg.Shell.Environment.Inherit = ShellEnvironmentInheritSelected
	cfg.Tunnel.Enabled = false
	cfg.Shell.Environment.Names = []string{"GOPATH", "PATH"}
	cfg.Shell.Environment.Set = map[string]string{"GOFLAGS": "-mod=mod", "GOROOT": "${SDK_HOME}/go"}
	cfg.Shell.Environment.Unset = []string{"CI"}
	cfg.Shell.Environment.PathPrepend = []string{"${SDK_HOME}/bin"}
	cfg.Shell.Environment.PathAppend = []string{"/local/toolchain"}
	if err := saveAt(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"), cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := loadAt(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(loaded.Shell, cfg.Shell) {
		t.Fatalf("shell policy round trip changed: got=%#v want=%#v", loaded.Shell, cfg.Shell)
	}
	onDisk, err := os.ReadFile(filepath.Join(root, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(onDisk), "${SDK_HOME}/go") || strings.Contains(string(onDisk), "host-only-credential-value") {
		t.Fatal("persisted template was unexpectedly resolved")
	}
	cfg.Shell.Environment.Set = map[string]string{}
	if err := saveAt(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"), cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err = loadAt(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"))
	if err != nil || len(loaded.Shell.Environment.Set) != 0 {
		t.Fatalf("removed shell assignment survived persistence: %#v err=%v", loaded.Shell.Environment.Set, err)
	}
}

func TestShellPolicyInheritanceRequiresExplicitOptIn(t *testing.T) {
	cfg := Default()
	cfg.HTTP.MCP.Auth.TokenHash = "test-mcp-hash"
	if value, err := RawValue(cfg, "shell.environment.inherit"); err != nil || value != "default" {
		t.Fatalf("legacy shell policy was not represented as restricted default: %q (%v)", value, err)
	}
	if err := SetValueValidated(&cfg, "shell.environment.inherit", "all"); err != nil {
		t.Fatal(err)
	}
	if cfg.Shell.Environment.Inherit != ShellEnvironmentInheritAll {
		t.Fatal("explicit full host inheritance was not persisted")
	}
	if err := SetValueValidated(&cfg, "shell.environment.inherit", "default"); err != nil {
		t.Fatal(err)
	}
	if cfg.Shell.Environment.Inherit != "" {
		t.Fatalf("restricted inherited default was not restored: %q", cfg.Shell.Environment.Inherit)
	}
}

func TestShellPolicyPersistedDefaultKeepsRestrictedAgentInheritance(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := Default()
	cfg.HTTP.MCP.Auth.TokenHash = "test-mcp-hash"
	root := t.TempDir()
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	if err := saveAt(configPath, secretPath, cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := loadAt(configPath, secretPath)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Shell.Environment.Inherit != "" {
		t.Fatalf("default config save silently expanded the agent environment to %q", loaded.Shell.Environment.Inherit)
	}
	if err := SetValueValidated(&loaded, "shell.environment.inherit", "all"); err != nil {
		t.Fatal(err)
	}
	if err := saveAt(configPath, secretPath, loaded); err != nil {
		t.Fatal(err)
	}
	reloaded, err := loadAt(configPath, secretPath)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Shell.Environment.Inherit != ShellEnvironmentInheritAll {
		t.Fatal("explicit full host inheritance was lost during save or reload")
	}
}

func TestShellPolicyValidationRejectsUnsafeConfiguration(t *testing.T) {
	tests := []struct {
		name   string
		change func(*ShellConfig)
	}{
		{"invalid mode", func(s *ShellConfig) { s.Execution.Mode = "auto" }},
		{"invalid inheritance", func(s *ShellConfig) { s.Environment.Inherit = "maybe" }},
		{"selected without names", func(s *ShellConfig) { s.Environment.Inherit = ShellEnvironmentInheritSelected }},
		{"names without selected", func(s *ShellConfig) { s.Environment.Names = []string{"PATH"} }},
		{"invalid names", func(s *ShellConfig) {
			s.Environment.Names = []string{"BAD=ENV"}
			s.Environment.Inherit = ShellEnvironmentInheritSelected
		}},
		{"windows name collisions", func(s *ShellConfig) {
			s.Environment.Names = []string{"PATH", "path"}
			s.Environment.Inherit = ShellEnvironmentInheritSelected
		}},
		{"reserved inherited", func(s *ShellConfig) {
			s.Environment.Names = []string{"CM_CONFIG_DIR"}
			s.Environment.Inherit = ShellEnvironmentInheritSelected
		}},
		{"reserved set", func(s *ShellConfig) { s.Environment.Set = map[string]string{"CM_CONTROL_APPROVAL": "forged"} }},
		{"reserved unset", func(s *ShellConfig) { s.Environment.Unset = []string{"HOME"} }},
		{"reserved host interpolation", func(s *ShellConfig) { s.Environment.Set = map[string]string{"TOKEN": "${cm_config_dir}"} }},
		{"invalid interpolation", func(s *ShellConfig) { s.Environment.Set = map[string]string{"TOKEN": "${INVALID-NAME}"} }},
		{"truncated interpolation", func(s *ShellConfig) { s.Environment.Set = map[string]string{"TOKEN": "${BROKEN"} }},
		{"line break injection", func(s *ShellConfig) { s.Environment.Set = map[string]string{"TOKEN": "value\nNEXT=1"} }},
		{"duplicate set", func(s *ShellConfig) { s.Environment.Set = map[string]string{"Token": "one", "TOKEN": "two"} }},
		{"set unset conflict", func(s *ShellConfig) {
			s.Environment.Set = map[string]string{"TOKEN": "one"}
			s.Environment.Unset = []string{"token"}
		}},
		{"invalid unset name", func(s *ShellConfig) { s.Environment.Unset = []string{"BAD NAME"} }},
		{"empty path", func(s *ShellConfig) { s.Environment.PathPrepend = []string{""} }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			shell := Default().Shell
			tt.change(&shell)
			if err := ValidateShellConfig(shell); err == nil {
				t.Fatalf("accepted invalid shell policy: %#v", shell)
			}
		})
	}
}

func TestShellPolicySettingsAndRedactedConfigViews(t *testing.T) {
	cfg := Default()
	cfg.Tunnel.Enabled = false
	cfg.HTTP.MCP.Auth.TokenHash = "test-mcp-hash"
	if err := SetValueValidated(&cfg, "shell.environment.names", "PATH,GOPATH"); err != nil {
		t.Fatal(err)
	}
	if cfg.Shell.Environment.Inherit != ShellEnvironmentInheritSelected {
		t.Fatal("setting selected host names must activate selected inheritance")
	}
	if err := SetValueValidated(&cfg, "shell.environment.set", `{"TOKEN":"literal-private-value","SDK":"${SDK_HOME}/bin"}`); err != nil {
		t.Fatal(err)
	}
	if err := SetValueValidated(&cfg, "shell.environment.path_prepend", "${SDK_HOME}/bin,/opt/go/bin"); err != nil {
		t.Fatal(err)
	}
	if err := SetValueValidated(&cfg, "shell.environment.path_append", "/opt/rust/bin"); err != nil {
		t.Fatal(err)
	}
	spec, ok := SettingByKey("shell.environment.set")
	if !ok || !spec.Sensitive || spec.Readable || !spec.Writable {
		t.Fatalf("unsafe shell assignments setting metadata: %#v, found=%v", spec, ok)
	}
	if actual, err := RawValue(cfg, "shell.environment.set"); err != nil || actual != RedactedValue {
		t.Fatalf("shell assignments raw read not redacted: %q (%v)", actual, err)
	}
	if display, err := DisplayValue(cfg, spec); err != nil || display != "configured" {
		t.Fatalf("shell assignment status=%q err=%v", display, err)
	}
	if state, err := State(cfg, spec); err != nil || state != FieldStateCustom {
		t.Fatalf("shell assignments state=%q err=%v", state, err)
	}
	tree, err := RedactedTree(cfg)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(tree)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "literal-private-value") {
		t.Fatalf("shell assignment leaked into redacted config view: %s", encoded)
	}
	if value, err := RedactedValueAt(cfg, "shell.environment.set.TOKEN"); err != nil || value != RedactedValue {
		t.Fatalf("nested shell assignment redaction=%v err=%v", value, err)
	}
	before := cloneConfig(cfg)
	if err := SetValueValidated(&cfg, "shell.environment.set", `{"CM_CONFIG_DIR":"forgery"}`); err == nil {
		t.Fatal("reserved assignment accepted")
	}
	if err := SetValueValidated(&cfg, "shell.environment.set", `{"TOKEN":"first","TOKEN":"second"}`); err == nil {
		t.Fatal("duplicate JSON assignment silently replaced an earlier value")
	}
	if !reflect.DeepEqual(cfg.Shell, before.Shell) {
		t.Fatal("failed assignment altered config")
	}
	if err := SetValueValidated(&cfg, "shell.environment.inherit", "none"); err != nil {
		t.Fatal(err)
	}
	if cfg.Shell.Environment.Inherit != ShellEnvironmentInheritNone || len(cfg.Shell.Environment.Names) != 0 {
		t.Fatal("inheritance setting failed to clear stale selections")
	}
}

func TestShellPolicyOverlayPreservesGlobalPrivilegeCeiling(t *testing.T) {
	base := Default().Shell
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Execution: ShellExecutionConfig{Mode: ShellExecutionHost}}); err == nil {
		t.Fatal("overlay elevated protected shell to host")
	}
	base.Environment.Inherit = ShellEnvironmentInheritSelected
	base.Environment.Names = []string{"PATH", "SDK_HOME"}
	base.Environment.Set = map[string]string{"GLOBAL": "unchangeable"}
	base.Environment.Unset = []string{"INTERNAL"}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{Inherit: ShellEnvironmentInheritAll}}); err == nil {
		t.Fatal("overlay expanded inheritance ceiling")
	}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{Names: []string{"PATH", "HOST_SECRET"}}}); err == nil {
		t.Fatal("overlay expanded selected name ceiling without an inherit change")
	}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{Set: map[string]string{"TOKEN": "${SECRET_HOST}"}}}); err == nil {
		t.Fatal("overlay referenced host variable outside global allowlist")
	}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{Set: map[string]string{"TOKEN": "${INTERNAL}"}}}); err == nil {
		t.Fatal("overlay referenced globally removed host variable")
	}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{PathPrepend: []string{"${SECRET_HOST}/bin"}}}); err == nil {
		t.Fatal("overlay referenced hidden host variable through PATH")
	}
	if _, err := ApplyShellConfigOverlay(base, ShellConfig{Environment: ShellEnvironmentConfig{Set: map[string]string{"global": "overwrite"}}}); err == nil {
		t.Fatal("overlay modified global assignment")
	}
	overlay := ShellConfig{Environment: ShellEnvironmentConfig{Inherit: ShellEnvironmentInheritSelected,
		Names: []string{"SDK_HOME"}, Set: map[string]string{"CUSTOM": "${SDK_HOME}/bin"}, Unset: []string{"CI"}, PathAppend: []string{"${SDK_HOME}/tool"}}}
	merged, err := ApplyShellConfigOverlay(base, overlay)
	if err != nil {
		t.Fatal(err)
	}
	if merged.Execution.Mode != ShellExecutionSandbox || !reflect.DeepEqual(merged.Environment.Names, []string{"SDK_HOME"}) || merged.Environment.Set["CUSTOM"] != "${SDK_HOME}/bin" || merged.Environment.Set["GLOBAL"] != "unchangeable" || len(merged.Environment.Unset) != 2 {
		t.Fatalf("unexpected narrowed overlay: %#v", merged)
	}
	merged.Environment.Set["GLOBAL"] = "mutated"
	merged.Environment.Names[0] = "mutated"
	if base.Environment.Set["GLOBAL"] != "unchangeable" || base.Environment.Names[0] != "PATH" {
		t.Fatal("overlay retained mutable references to global policy")
	}
}

func TestShellPolicyRuntimeSnapshotsDeepCopy(t *testing.T) {
	cfg := Default()
	cfg.Shell.Environment.Names = []string{"SDK_HOME"}
	cfg.Shell.Environment.Inherit = ShellEnvironmentInheritSelected
	cfg.Shell.Environment.Set = map[string]string{"CUSTOM": "${SDK_HOME}/bin"}
	cfg.Shell.Environment.Unset = []string{"CI"}
	cfg.Shell.Environment.PathPrepend = []string{"/opt/one"}
	cfg.Shell.Environment.PathAppend = []string{"/opt/two"}
	store := NewRuntimeStore(cfg)
	view := store.Snapshot()
	view.Shell.Environment.Names[0] = "changed"
	view.Shell.Environment.Set["CUSTOM"] = "changed"
	view.Shell.Environment.Unset[0] = "changed"
	view.Shell.Environment.PathPrepend[0] = "changed"
	view.Shell.Environment.PathAppend[0] = "changed"
	if !reflect.DeepEqual(store.Snapshot().Shell, cfg.Shell) {
		t.Fatal("runtime shell snapshot leaked mutable policy state")
	}
}
