package cli

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
)

var (
	releaseSmokeConfigActionPattern  = regexp.MustCompile(`\["config",\s*"(set|get|unset)",\s*"([^"]+)"`)
	releaseSmokeStaticSetPattern     = regexp.MustCompile(`\["config",\s*"set",\s*"([^"]+)",\s*"([^"]*)"\]`)
	releaseSmokeConfigCommandPattern = regexp.MustCompile(`\["config",\s*"([^"]+)"`)
)

func TestReleaseSmokeConfigSurfaceMatchesCanonicalAuthority(t *testing.T) {
	source := releaseSmokeSource(t)
	seen := map[string]struct{}{}

	for _, match := range releaseSmokeConfigActionPattern.FindAllStringSubmatch(source, -1) {
		action, key := match[1], match[2]
		spec, ok := config.SettingByKey(key)
		if !ok {
			t.Errorf("release smoke %s uses unknown config key %q", action, key)
			continue
		}
		if spec.Key != key {
			t.Errorf("release smoke %s uses non-canonical config key %q; canonical key is %q", action, key, spec.Key)
		}
		switch action {
		case "set", "unset":
			if !spec.Writable {
				t.Errorf("release smoke %s targets non-writable config key %q", action, key)
			}
		case "get":
			if !spec.Readable {
				t.Errorf("release smoke get targets non-readable config key %q", key)
			}
		}
		seen[key] = struct{}{}
	}

	if len(seen) == 0 {
		t.Fatal("release smoke contains no canonical config key coverage")
	}

	for _, match := range releaseSmokeStaticSetPattern.FindAllStringSubmatch(source, -1) {
		key, value := match[1], match[2]
		cfg := config.Default()
		if err := config.SetValue(&cfg, key, value); err != nil {
			t.Errorf("release smoke literal config value drifted: %s=%q: %v", key, value, err)
		}
	}
}

func TestReleaseSmokeConfigCommandsExist(t *testing.T) {
	source := releaseSmokeSource(t)
	root := newRootCommand()
	seen := map[string]struct{}{}

	for _, match := range releaseSmokeConfigCommandPattern.FindAllStringSubmatch(source, -1) {
		subcommand := strings.TrimSpace(match[1])
		if subcommand == "" {
			continue
		}
		seen[subcommand] = struct{}{}
		cmd, args, err := root.Find([]string{"config", subcommand})
		if err != nil || cmd == nil || len(args) != 0 || cmd.CommandPath() != root.CommandPath()+" config "+subcommand {
			t.Errorf("release smoke uses unavailable config command %q: cmd=%v args=%v err=%v", subcommand, cmd, args, err)
		}
	}

	if len(seen) == 0 {
		t.Fatal("release smoke contains no config command coverage")
	}
	commands := make([]string, 0, len(seen))
	for command := range seen {
		commands = append(commands, command)
	}
	sort.Strings(commands)
	for _, retired := range []string{"convert", "transform", "validate", "reload"} {
		if _, ok := seen[retired]; ok {
			t.Errorf("release smoke still uses retired config command %q; commands=%v", retired, commands)
		}
	}
}

func TestReleaseSmokeResetsInstallSetupBeforeStandaloneInit(t *testing.T) {
	source := releaseSmokeSource(t)
	steps := []string{
		`run(["install", "--force"], { quiet: true })`,
		`run(["down"], { quiet: true })`,
		`run(["uninit"], { quiet: true })`,
		`run(["init"], { quiet: true })`,
	}
	last := -1
	for _, step := range steps {
		index := strings.Index(source, step)
		if index < 0 {
			t.Fatalf("release smoke missing lifecycle step %q", step)
		}
		if index <= last {
			t.Fatalf("release smoke lifecycle step %q is out of order", step)
		}
		last = index
	}
}

func TestReleaseSmokeRuntimeOnlyKeepsManagedInstallBehindExplicitGate(t *testing.T) {
	source := releaseSmokeSource(t)
	const guard = "if (!runtimeOnly) {"
	guardIndex := strings.Index(source, guard)
	installIndex := strings.Index(source, `run(["install", "--force"], { quiet: true })`)
	resetIndex := strings.Index(source, `run(["uninit"], { quiet: true })`)
	initIndex := strings.Index(source, `run(["init"], { quiet: true })`)
	if !strings.Contains(source, `process.argv[3] === "--runtime-only"`) ||
		guardIndex < 0 || installIndex < guardIndex || resetIndex < installIndex ||
		initIndex < resetIndex || strings.Count(source, `run(["install", "--force"]`) != 1 {
		t.Fatal("runtime-only smoke must skip both managed installation and its reset while preserving the full default release path")
	}
	if !strings.Contains(source[resetIndex:initIndex], "\n  }") {
		t.Fatal("managed install/reset does not terminate before standalone runtime init")
	}
	if !strings.Contains(source, `const prefix = runtimeOnly ? "runtime-only smoke:`) {
		t.Fatal("runtime-only smoke must identify itself distinctly from the full release gate")
	}
}

func TestReleaseSmokeFailuresStillCleanUpIsolatedState(t *testing.T) {
	source := releaseSmokeSource(t)
	if !strings.Contains(source, "catch (error) {") ||
		!strings.Contains(source, "process.exitCode = 1") ||
		!strings.Contains(source, "if (child) await stopChild(child)") ||
		!strings.Contains(source, "await rm(home, { recursive: true, force: true })") ||
		!strings.Contains(source, "throw new Error(message)") ||
		strings.Contains(source, "process.exit(1)") {
		t.Fatal("release smoke must unwind through finally and remove its test-owned runtime even on failure")
	}
}

func releaseSmokeSource(t *testing.T) string {
	t.Helper()
	_, current, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve release smoke contract test path")
	}
	path := filepath.Clean(filepath.Join(filepath.Dir(current), "..", "..", "scripts", "release", "smoke.mjs"))
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read release smoke %s: %v", path, err)
	}
	return string(data)
}
