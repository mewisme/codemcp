package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const (
	testShellWorkspaceOne = "ws_1234567890abcdef"
	testShellWorkspaceTwo = "ws_abcdef0123456789"
)

func TestWorkspaceShellOverlayAcceptsExistingWorkspaceIdentityForms(t *testing.T) {
	cfg := Default()
	cfg.Shell.Workspaces = map[string]ShellWorkspaceOverlay{
		"ws_test":  {Environment: ShellEnvironmentConfig{Unset: []string{"CI"}}},
		"ws_A-B_1": {Environment: ShellEnvironmentConfig{Unset: []string{"NO_COLOR"}}},
	}
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		t.Fatalf("registered legacy workspace identities were rejected: %v", err)
	}
	for workspaceID, expected := range map[string]string{"ws_test": "CI", "ws_A-B_1": "NO_COLOR"} {
		resolved, err := EffectiveShellConfigForWorkspace(cfg.Shell, workspaceID)
		if err != nil || len(resolved.Environment.Unset) != 1 || resolved.Environment.Unset[0] != expected {
			t.Fatalf("legacy workspace identity %q did not resolve its operator policy: %#v (%v)", workspaceID, resolved, err)
		}
	}
}

func testWorkspaceShellConfig() Config {
	cfg := Default()
	cfg.Tunnel.Enabled = false
	cfg.Shell.Path = []string{"/opt/global/bin"}
	cfg.Shell.Environment.Inherit = ShellEnvironmentInheritSelected
	cfg.Shell.Environment.Names = []string{"PATH", "SDK_HOME"}
	cfg.Shell.Environment.Set = map[string]string{"GLOBAL": "fixed"}
	cfg.Shell.Workspaces[testShellWorkspaceOne] = ShellWorkspaceOverlay{
		Path:      []string{"/opt/project/bin"},
		Execution: ShellExecutionConfig{Mode: ShellExecutionSandbox},
		Environment: ShellEnvironmentConfig{
			Inherit: ShellEnvironmentInheritSelected, Names: []string{"SDK_HOME"},
			Set:   map[string]string{"SDK": "${SDK_HOME}/go"},
			Unset: []string{"CI"}, PathPrepend: []string{"${SDK_HOME}/bin"},
			PathAppend: []string{"/opt/project/tools"},
		},
	}
	cfg.Shell.Workspaces[testShellWorkspaceTwo] = ShellWorkspaceOverlay{Environment: ShellEnvironmentConfig{Inherit: ShellEnvironmentInheritNone}}
	return cfg
}

func TestWorkspaceShellGlobalConfigRoundTripAndRemoval(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	cfg := testWorkspaceShellConfig()
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(loaded.Shell, cfg.Shell) {
		t.Fatalf("global workspace shell policies did not round trip: got=%#v want=%#v", loaded.Shell, cfg.Shell)
	}
	data, err := os.ReadFile(filepath.Join(root, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var persisted struct {
		Shell struct {
			Workspaces map[string]ShellWorkspaceOverlay `json:"workspaces"`
		} `json:"shell"`
	}
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(persisted.Shell.Workspaces, cfg.Shell.Workspaces) {
		t.Fatalf("overrides not persisted under global shell.workspaces: %#v", persisted.Shell.Workspaces)
	}
	// Workspace-local files are never consulted by global config loading.
	workspaceLocal := filepath.Join(t.TempDir(), ".cm", "shell.json")
	if err := os.MkdirAll(filepath.Dir(workspaceLocal), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(workspaceLocal, []byte(`{"execution":{"mode":"host"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	again, err := LoadAt(root)
	if err != nil || !reflect.DeepEqual(again.Shell, loaded.Shell) {
		t.Fatalf("workspace-local file affected global shell policy: %v", err)
	}
	delete(loaded.Shell.Workspaces, testShellWorkspaceTwo)
	if err := SaveAt(root, loaded); err != nil {
		t.Fatal(err)
	}
	reloaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := reloaded.Shell.Workspaces[testShellWorkspaceTwo]; exists {
		t.Fatal("removed workspace override survived config merge")
	}
	delete(loaded.Shell.Workspaces, testShellWorkspaceOne)
	if err := SaveAt(root, loaded); err != nil {
		t.Fatal(err)
	}
	reloaded, err = LoadAt(root)
	if err != nil || len(reloaded.Shell.Workspaces) != 0 {
		t.Fatalf("cleared workspace overrides survived config merge: %v: %#v", err, reloaded.Shell.Workspaces)
	}
}

func TestWorkspaceShellOverlayValidationFailsClosed(t *testing.T) {
	base := testWorkspaceShellConfig()
	cases := []struct {
		name string
		edit func(*Config)
	}{
		{"sandbox to host", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Execution.Mode = ShellExecutionHost
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"inheritance all", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Environment.Inherit = ShellEnvironmentInheritAll
			item.Environment.Names = nil
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"extra selected host name", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Environment.Names = []string{"PATH", "HOST_SECRET"}
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"host interpolation outside ceiling", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Environment.Set["TOKEN"] = "${HOST_SECRET}"
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"replace global assignment", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Environment.Set["global"] = "replaced"
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"bad environment name", func(cfg *Config) {
			item := cfg.Shell.Workspaces[testShellWorkspaceOne]
			item.Environment.Set["BAD NAME"] = "unsafe"
			cfg.Shell.Workspaces[testShellWorkspaceOne] = item
		}},
		{"empty workspace ID", func(cfg *Config) {
			cfg.Shell.Workspaces[""] = ShellWorkspaceOverlay{}
		}},
		{"workspace path as ID", func(cfg *Config) {
			cfg.Shell.Workspaces["../workspace"] = ShellWorkspaceOverlay{}
		}},
		{"container ID", func(cfg *Config) {
			cfg.Shell.Workspaces["wsc_1234567890abcdef"] = ShellWorkspaceOverlay{}
		}},
		{"workspace ID contains a dot", func(cfg *Config) {
			cfg.Shell.Workspaces["ws_abc.def"] = ShellWorkspaceOverlay{}
		}},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			cfg := cloneConfig(base)
			tt.edit(&cfg)
			if err := ValidateShellConfig(cfg.Shell); err == nil {
				t.Fatal("invalid workspace overlay accepted during validation")
			}
			if err := Validate(cfg); err == nil || !strings.Contains(err.Error(), "shell.workspaces") {
				t.Fatalf("global config validation did not reject workspace overlay: %v", err)
			}
			root := t.TempDir()
			if err := SaveAt(root, cfg); err == nil {
				t.Fatal("invalid workspace overlay accepted by save")
			}
			if _, err := os.Stat(filepath.Join(root, "config.json")); !os.IsNotExist(err) {
				t.Fatalf("invalid workspace overlay created config state: %v", err)
			}
		})
	}
}

func TestWorkspaceShellConfigRejectsInvalidPolicyOnLoad(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	cfg := testWorkspaceShellConfig()
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	data, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var persisted Config
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	item := persisted.Shell.Workspaces[testShellWorkspaceOne]
	item.Execution.Mode = ShellExecutionHost
	persisted.Shell.Workspaces[testShellWorkspaceOne] = item
	data, err = json.Marshal(persisted)
	if err != nil {
		t.Fatal(err)
	}
	// A direct JSON mutation must not be trusted during LoadAt.
	if err := os.WriteFile(configPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadAt(root); err == nil {
		t.Fatal("load accepted unsafe persisted shell overlay")
	}
}

func TestWorkspaceShellMayNarrowGlobalHostExecution(t *testing.T) {
	cfg := testWorkspaceShellConfig()
	cfg.Shell.Execution.Mode = ShellExecutionHost
	if err := ValidateShellConfig(cfg.Shell); err != nil {
		t.Fatal(err)
	}
	policy, err := EffectiveShellConfigForWorkspace(cfg.Shell, testShellWorkspaceOne)
	if err != nil || policy.Execution.Mode != ShellExecutionSandbox {
		t.Fatalf("workspace restriction lost: policy=%#v err=%v", policy, err)
	}
	if _, err := ApplyShellConfigOverlay(cfg.Shell, ShellConfig{Workspaces: cfg.Shell.Workspaces}); err == nil {
		t.Fatal("nested workspace overlay accepted")
	}
}

func TestWorkspaceShellEffectivePolicyAndSnapshotIsolation(t *testing.T) {
	cfg := testWorkspaceShellConfig()
	store := NewRuntimeStore(cfg)
	first := store.Snapshot()
	second := store.Snapshot()
	converted := first.Shell.Workspaces[testShellWorkspaceOne].ToShellConfig()
	converted.Path[0] = "changed conversion"
	converted.Environment.Set["SDK"] = "changed conversion"
	if original := first.Shell.Workspaces[testShellWorkspaceOne]; original.Path[0] != "/opt/project/bin" || original.Environment.Set["SDK"] != "${SDK_HOME}/go" {
		t.Fatal("ToShellConfig leaked mutable policy references")
	}
	policy, err := EffectiveShellConfigForWorkspace(first.Shell, testShellWorkspaceOne)
	if err != nil {
		t.Fatal(err)
	}
	if policy.Workspaces != nil || policy.Execution.Mode != ShellExecutionSandbox ||
		!reflect.DeepEqual(policy.Path, []string{"/opt/project/bin", "/opt/global/bin"}) ||
		!reflect.DeepEqual(policy.Environment.Names, []string{"SDK_HOME"}) ||
		policy.Environment.Set["GLOBAL"] != "fixed" || policy.Environment.Set["SDK"] != "${SDK_HOME}/go" {
		t.Fatalf("unexpected workspace policy: %#v", policy)
	}
	missing, err := EffectiveShellConfigForWorkspace(first.Shell, "ws_0000000000000000")
	if err != nil || missing.Workspaces != nil || !reflect.DeepEqual(missing.Path, cfg.Shell.Path) {
		t.Fatalf("unknown workspace did not receive global policy: %v %#v", err, missing)
	}
	if _, err := EffectiveShellConfigForWorkspace(first.Shell, "../workspace"); err == nil {
		t.Fatal("unsafe workspace ID accepted during policy resolution")
	}
	// Mutate every nested mutable shape in the source, snapshots, and result.
	item := first.Shell.Workspaces[testShellWorkspaceOne]
	item.Path[0] = "changed"
	item.Environment.Names[0] = "changed"
	item.Environment.Set["SDK"] = "changed"
	item.Environment.Unset[0] = "changed"
	item.Environment.PathPrepend[0] = "changed"
	item.Environment.PathAppend[0] = "changed"
	first.Shell.Workspaces[testShellWorkspaceOne] = item
	delete(first.Shell.Workspaces, testShellWorkspaceTwo)
	policy.Environment.Set["GLOBAL"] = "changed"
	policy.Environment.Names[0] = "changed"
	cfgItem := cfg.Shell.Workspaces[testShellWorkspaceOne]
	cfgItem.Path[0] = "changed source"
	cfgItem.Environment.Set["SDK"] = "changed source"
	if !reflect.DeepEqual(second.Shell, store.Snapshot().Shell) {
		t.Fatal("snapshot or source mutation leaked into runtime policy")
	}
	if _, err := store.Update(func(next Config) (Config, error) {
		item := next.Shell.Workspaces[testShellWorkspaceOne]
		item.Environment.PathAppend[0] = "updated"
		next.Shell.Workspaces[testShellWorkspaceOne] = item
		return next, nil
	}); err != nil {
		t.Fatal(err)
	}
	if item := second.Shell.Workspaces[testShellWorkspaceOne]; item.Environment.PathAppend[0] != "/opt/project/tools" {
		t.Fatal("runtime update mutated previously returned snapshot")
	}
}
