package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	appcore "go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	managed "go.mewis.me/codemcp/internal/service"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

func TestConfigDirFlagOverridesEnvironment(t *testing.T) {
	defer configformat.SetRootPath("")
	envRoot := filepath.Join(t.TempDir(), "env")
	flagRoot := filepath.Join(t.TempDir(), "flag")
	t.Setenv(configformat.EnvConfigDir, envRoot)
	var output bytes.Buffer
	cmd := newRootCommand()
	cmd.SetOut(&output)
	cmd.SetErr(&output)
	cmd.SetArgs([]string{"--config-dir", flagRoot, "config", "path"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output.String(), filepath.Join(flagRoot, "config.json")) {
		t.Fatalf("config path output = %q", output.String())
	}
}

func TestConfigDirEnvironmentSelectsRoot(t *testing.T) {
	defer configformat.SetRootPath("")
	envRoot := filepath.Join(t.TempDir(), "env")
	t.Setenv(configformat.EnvConfigDir, envRoot)
	if got := configformat.RootPath(); got != envRoot {
		t.Fatalf("root path = %q, want %q", got, envRoot)
	}
}

func TestCLIConfigRootPrecedenceAndDispatchStability(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []struct {
		name string
		env  bool
		flag bool
	}{
		{name: "home default"},
		{name: "environment", env: true},
		{name: "flag over environment", env: true, flag: true},
		{name: "flag without environment", flag: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			defer configformat.SetRootPath("")
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv(configformat.EnvConfigDir, "")
			expected := filepath.Join(home, ".cm")
			if scenario.env {
				expected = filepath.Join(t.TempDir(), "env")
				t.Setenv(configformat.EnvConfigDir, expected)
			}
			argv := []string{"root-probe"}
			if scenario.flag {
				expected = filepath.Join(t.TempDir(), "flag")
				argv = append([]string{"--config-dir", expected}, argv...)
			}
			cmd := newRootCommand()
			cmd.SetOut(&bytes.Buffer{})
			cmd.SetErr(&bytes.Buffer{})
			cmd.AddCommand(&cobra.Command{
				Use: "root-probe",
				RunE: func(_ *cobra.Command, _ []string) error {
					if got := config.RootPath(); got != expected || !filepath.IsAbs(got) {
						t.Fatalf("dispatched root = %q, want absolute %q", got, expected)
					}
					originalUser, err := managed.NewSpec(config.RootPath(), binary, managed.ScopeUser, managed.Account{})
					if err != nil {
						return err
					}
					originalSystem, err := managed.NewSpec(config.RootPath(), binary, managed.ScopeSystem, managed.Account{})
					if err != nil {
						return err
					}
					t.Setenv(configformat.EnvConfigDir, filepath.Join(t.TempDir(), "changed-env"))
					t.Setenv("HOME", t.TempDir())
					t.Setenv("USERPROFILE", t.TempDir())
					if got := config.RootPath(); got != expected {
						t.Fatalf("root switched after dispatch: %q, want %q", got, expected)
					}
					for _, old := range []managed.Spec{originalUser, originalSystem} {
						current, err := managed.NewSpec(config.RootPath(), binary, old.Scope, managed.Account{})
						if err != nil {
							return err
						}
						if current.ID != old.ID || current.ConfigRoot != expected || current.Binary != old.Binary {
							t.Fatalf("managed identity drifted after environment change: old=%#v current=%#v", old, current)
						}
						if args := managed.Args(current); len(args) < 2 || args[0] != "--config-dir" || args[1] != expected {
							t.Fatalf("managed process lost pinned root: %v", args)
						}
					}
					return nil
				},
			})
			cmd.SetArgs(argv)
			if err := cmd.Execute(); err != nil {
				t.Fatal(err)
			}
			if got := config.RootPath(); got != expected {
				t.Fatalf("post-dispatch root = %q, want %q", got, expected)
			}
		})
	}
}

func TestCLIDeveloperDispatchMatchesManagedServiceLauncherRoot(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []struct {
		name string
		env  bool
		flag bool
	}{
		{name: "default home"},
		{name: "environment", env: true},
		{name: "flag overrides environment", env: true, flag: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			defer configformat.SetRootPath("")
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv(configformat.EnvConfigDir, "")
			expected := filepath.Join(home, ".cm")
			if scenario.env {
				expected = filepath.Join(t.TempDir(), "environment")
				t.Setenv(configformat.EnvConfigDir, expected)
			}
			args := []string{"dev-probe"}
			if scenario.flag {
				expected = filepath.Join(t.TempDir(), "explicit")
				args = append([]string{"--config-dir", expected}, args...)
			}

			developer := newRootCommand()
			developer.SetOut(&bytes.Buffer{})
			developer.SetErr(&bytes.Buffer{})
			developer.AddCommand(&cobra.Command{Use: "dev-probe", RunE: func(*cobra.Command, []string) error {
				if got := config.RootPath(); got != expected {
					t.Fatalf("developer dispatch root = %q, want %q", got, expected)
				}
				return nil
			}})
			developer.SetArgs(args)
			if err := developer.Execute(); err != nil {
				t.Fatal(err)
			}

			spec, err := managed.NewSpec(config.RootPath(), binary, managed.ScopeUser, managed.Account{})
			if err != nil {
				t.Fatal(err)
			}
			launcherArgs := managed.Args(spec)
			if len(launcherArgs) < 4 || launcherArgs[0] != "--config-dir" || launcherArgs[1] != expected {
				t.Fatalf("managed service launcher did not pin developer root: %v", launcherArgs)
			}

			changedHome := t.TempDir()
			t.Setenv("HOME", changedHome)
			t.Setenv("USERPROFILE", changedHome)
			t.Setenv(configformat.EnvConfigDir, filepath.Join(t.TempDir(), "changed-config"))
			if err := configformat.SetRootPath(""); err != nil {
				t.Fatal(err)
			}
			serviceCommand := newRootCommand()
			serviceCommand.SetOut(&bytes.Buffer{})
			serviceCommand.SetErr(&bytes.Buffer{})
			serviceRun, _, err := serviceCommand.Find([]string{"_service", "run"})
			if err != nil {
				t.Fatal(err)
			}
			serviceRun.RunE = func(cmd *cobra.Command, _ []string) error {
				if got := config.RootPath(); got != expected {
					t.Fatalf("managed dispatch root = %q, want %q", got, expected)
				}
				serviceID, err := cmd.Flags().GetString("service-id")
				if err != nil || serviceID != spec.ID {
					t.Fatalf("managed service ID = %q, want %q: %v", serviceID, spec.ID, err)
				}
				snapshot := managed.EnvironmentSnapshot{Values: map[string]string{
					"HOME":                    t.TempDir(),
					"USERPROFILE":             t.TempDir(),
					configformat.EnvConfigDir: filepath.Join(t.TempDir(), "snapshot-config"),
				}}
				if err := managed.ApplyEnvironment(snapshot); err != nil {
					return err
				}
				if got := config.RootPath(); got != expected {
					t.Fatalf("snapshot changed managed root = %q, want %q", got, expected)
				}
				return nil
			}
			serviceCommand.SetArgs(launcherArgs)
			if err := serviceCommand.Execute(); err != nil {
				t.Fatal(err)
			}
			if got := config.RootPath(); got != expected {
				t.Fatalf("post-launch root = %q, want %q", got, expected)
			}
		})
	}
}

func TestCLIRejectsExplicitBlankConfigDirBeforeDispatch(t *testing.T) {
	for _, flagArgs := range []struct {
		name string
		args []string
	}{
		{name: "equals empty", args: []string{"--config-dir="}},
		{name: "equals whitespace", args: []string{"--config-dir=  "}},
		{name: "separate whitespace", args: []string{"--config-dir", " \t "}},
	} {
		for _, envConfigured := range []bool{false, true} {
			for _, commandArgs := range [][]string{{"config", "path"}, {"uninit"}} {
				name := flagArgs.name + "/" + strings.Join(commandArgs, " ")
				if envConfigured {
					name += "/env"
				} else {
					name += "/default"
				}
				t.Run(name, func(t *testing.T) {
					defer configformat.SetRootPath("")
					home := t.TempDir()
					envRoot := filepath.Join(t.TempDir(), "env")
					pinnedRoot := filepath.Join(t.TempDir(), "pinned")
					t.Setenv("HOME", home)
					t.Setenv("USERPROFILE", home)
					t.Setenv(configformat.EnvConfigDir, "")
					if envConfigured {
						t.Setenv(configformat.EnvConfigDir, envRoot)
					}
					roots := []string{filepath.Join(home, ".cm"), envRoot, pinnedRoot}
					for _, root := range roots {
						if err := os.MkdirAll(root, 0700); err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(filepath.Join(root, "sentinel"), []byte("keep"), 0600); err != nil {
							t.Fatal(err)
						}
					}
					if err := configformat.SetRootPath(pinnedRoot); err != nil {
						t.Fatal(err)
					}
					cmd := newRootCommand()
					cmd.SetOut(&bytes.Buffer{})
					cmd.SetErr(&bytes.Buffer{})
					command, _, err := cmd.Find(commandArgs)
					if err != nil {
						t.Fatal(err)
					}
					dispatched := false
					command.RunE = func(*cobra.Command, []string) error {
						dispatched = true
						return nil
					}
					cmd.SetArgs(append(append([]string{}, flagArgs.args...), commandArgs...))
					if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "--config-dir must not be empty") {
						t.Fatalf("explicit blank flag must fail before dispatch, got %v", err)
					}
					if dispatched {
						t.Fatal("command dispatched with blank --config-dir")
					}
					if got := config.RootPath(); got != pinnedRoot {
						t.Fatalf("failed flag changed pinned root to %q, want %q", got, pinnedRoot)
					}
					for _, root := range roots {
						entries, err := os.ReadDir(root)
						if err != nil {
							t.Fatal(err)
						}
						if len(entries) != 1 || entries[0].Name() != "sentinel" {
							t.Fatalf("config root %q modified: %v", root, entries)
						}
						data, err := os.ReadFile(filepath.Join(root, "sentinel"))
						if err != nil || string(data) != "keep" {
							t.Fatalf("config root %q sentinel modified: %q, %v", root, data, err)
						}
					}
				})
			}
		}
	}
}

func TestCLIRejectsUnsafeConfigDirWithoutEnvironmentFallback(t *testing.T) {
	for _, invalidRoot := range []struct {
		name string
		path func(string) string
	}{
		{name: "home directory", path: func(home string) string { return home }},
		{name: "filesystem root", path: func(home string) string { return filepath.VolumeName(home) + string(filepath.Separator) }},
	} {
		t.Run(invalidRoot.name, func(t *testing.T) {
			defer configformat.SetRootPath("")
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			envRoot := filepath.Join(t.TempDir(), "environment")
			t.Setenv(configformat.EnvConfigDir, envRoot)
			pinned := filepath.Join(t.TempDir(), "pinned")
			if err := configformat.SetRootPath(pinned); err != nil {
				t.Fatal(err)
			}
			cmd := newRootCommand()
			cmd.SetOut(&bytes.Buffer{})
			cmd.SetErr(&bytes.Buffer{})
			dispatched := false
			cmd.AddCommand(&cobra.Command{Use: "dev-probe", RunE: func(*cobra.Command, []string) error {
				dispatched = true
				return nil
			}})
			cmd.SetArgs([]string{"--config-dir", invalidRoot.path(home), "dev-probe"})
			if err := cmd.Execute(); err == nil {
				t.Fatal("unsafe --config-dir was accepted")
			}
			if dispatched {
				t.Fatal("unsafe --config-dir reached command dispatch")
			}
			if got := config.RootPath(); got != pinned {
				t.Fatalf("unsafe --config-dir switched root to %q, want %q", got, pinned)
			}
		})
	}
}

func TestCLIConfigRootMissingHomeFailsClosed(t *testing.T) {
	defer configformat.SetRootPath("")
	t.Setenv(configformat.EnvConfigDir, "")
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	t.Setenv("HOMEDRIVE", "")
	t.Setenv("HOMEPATH", "")
	if _, err := os.UserHomeDir(); err == nil {
		t.Skip("platform supplies a home despite cleared home environment")
	}
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	cmd := newRootCommand()
	cmd.SetOut(&bytes.Buffer{})
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs([]string{"config", "path"})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "absolute user home directory unavailable") {
		t.Fatalf("missing home must prevent dispatch, got %v", err)
	}
	if got := config.RootPath(); got != "" {
		t.Fatalf("missing home selected root %q", got)
	}
	explicit := filepath.Join(t.TempDir(), "explicit")
	t.Setenv(configformat.EnvConfigDir, explicit)
	cmd = newRootCommand()
	cmd.SetOut(&bytes.Buffer{})
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs([]string{"config", "path"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("explicit root without home: %v", err)
	}
	if got := config.RootPath(); got != explicit {
		t.Fatalf("explicit root without home = %q, want %q", got, explicit)
	}
}

func TestCLIConfigRootRejectsRelativeHome(t *testing.T) {
	defer configformat.SetRootPath("")
	t.Setenv(configformat.EnvConfigDir, "")
	t.Setenv("HOME", "relative-home")
	t.Setenv("USERPROFILE", "relative-home")
	home, err := os.UserHomeDir()
	if err != nil || filepath.IsAbs(home) {
		t.Skip("platform does not expose a relative home path")
	}
	cmd := newRootCommand()
	cmd.SetOut(&bytes.Buffer{})
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs([]string{"config", "path"})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "absolute user home directory unavailable") {
		t.Fatalf("relative home must prevent dispatch, got %v", err)
	}
}

func TestInitWithConfigDirDoesNotTouchDefaultRoot(t *testing.T) {
	defer configformat.SetRootPath("")
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(configformat.EnvConfigDir, "")
	defaultRoot := filepath.Join(home, ".cm")
	if err := os.MkdirAll(defaultRoot, 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(defaultRoot, "sentinel")
	if err := os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "test-config")
	cmd := newRootCommand()
	cmd.SetOut(&bytes.Buffer{})
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs([]string{"--config-dir", isolated, "init"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(isolated, "config.json")); err != nil {
		t.Fatalf("isolated config missing: %v", err)
	}
	loaded, err := config.LoadAt(isolated)
	if err != nil {
		t.Fatal(err)
	}
	for _, contract := range config.DefaultOnCapabilityContracts() {
		value, err := config.RawValue(loaded, contract.Key)
		if err != nil {
			t.Fatalf("%s: %v", contract.Key, err)
		}
		if value != "true" {
			t.Fatalf("fresh init %s = %q, want true", contract.Key, value)
		}
	}
	runtime, err := appcore.New(loaded)
	if err != nil {
		t.Fatalf("fresh init config is not runtime-constructible: %v", err)
	}
	if err := runtime.Start(t.Context()); err != nil {
		t.Fatalf("fresh init config is not runtime-bootable: %v", err)
	}
	if err := runtime.Stop(); err != nil {
		t.Fatalf("stop fresh init runtime: %v", err)
	}
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "keep" {
		t.Fatalf("default config root was touched: data=%q err=%v", data, err)
	}
}

func TestInitPresentationUsesCompletedProgressAndSingleBlockGaps(t *testing.T) {
	defer configformat.SetRootPath("")
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := filepath.Join(t.TempDir(), "init-config")
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	caps := presentation.Capabilities{
		StdoutTTY: true, StderrTTY: true, Width: 100, Unicode: true, RawUnicode: true, Interactive: true,
	}
	writer := presentation.WrapWriter(&output, caps)
	cmd := initCommand()
	addLoggingFlags(cmd)
	setCommandPresentationTitle(cmd, "Initialize CodeMCP")
	cmd.SetOut(writer)
	cmd.SetErr(writer)
	cmd.SetContext(tracepkg.WithObserver(cmd.Context(), commandTraceObserver(cmd)))
	if err := cmd.RunE(cmd, nil); err != nil {
		t.Fatal(err)
	}
	closeCommandProgress(cmd, nil)
	text := output.String()
	for _, expected := range []string{
		"┌  Initialize CodeMCP",
		"◆  Saved configuration\n│\n✓  CodeMCP initialized",
		"│  config",
		"└  Done",
	} {
		if !strings.Contains(text, expected) {
			t.Fatalf("init presentation missing %q: %q", expected, text)
		}
	}
	if !strings.Contains(strings.ReplaceAll(text, "\n│    ", ""), filepath.Join(root, "config.json")) {
		t.Fatalf("init presentation lost wrapped config path: %q", text)
	}
	if strings.Contains(text, "◆  Saving configuration") {
		t.Fatalf("completed progress kept active wording: %q", text)
	}
	if strings.Contains(text, "\n│\n│\n") {
		t.Fatalf("init presentation contains duplicate empty rail lines: %q", text)
	}
}

func TestRemoveConfigRootRequiresManagedCustomRoot(t *testing.T) {
	custom := filepath.Join(t.TempDir(), "custom")
	if err := os.MkdirAll(custom, 0700); err != nil {
		t.Fatal(err)
	}
	if err := removeConfigRoot(custom); err == nil {
		t.Fatal("unmanaged custom root was removed")
	}
	if err := config.SaveAt(custom, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := removeConfigRoot(custom); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(custom); !os.IsNotExist(err) {
		t.Fatalf("managed custom root still exists: %v", err)
	}
}

func TestRemoveConfigRootRejectsMarkerWithoutConfig(t *testing.T) {
	custom := filepath.Join(t.TempDir(), "incomplete")
	if err := configformat.MarkRoot(custom); err != nil {
		t.Fatal(err)
	}
	if err := removeConfigRoot(custom); err == nil {
		t.Fatal("marker-only root was removed without valid configuration")
	}
	if _, err := os.Stat(filepath.Join(custom, ".cm-root")); err != nil {
		t.Fatalf("rejected removal modified root ownership marker: %v", err)
	}
}
