package rules

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/instructionpolicy"
)

func TestKarpathyGlobalGuidelinesFollowIntegrationSetting(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	workspace := t.TempDir()
	load := func() []Rule {
		t.Helper()
		values, err := DiscoverWithUserForWorkspace(workspace, workspace, t.TempDir(), instructionpolicy.DefaultConfig())
		if err != nil {
			t.Fatal(err)
		}
		return values
	}
	contains := func(values []Rule) bool {
		for _, value := range values {
			if value.Path == "codemcp://integrations/karpathy" {
				if !value.AlwaysApply || !strings.Contains(value.Content, "Think Before Coding") || !strings.Contains(value.Content, "Goal-Driven Execution") {
					t.Fatalf("invalid global guidelines: %#v", value)
				}
				return true
			}
		}
		return false
	}
	if !contains(load()) {
		t.Fatal("default-enabled Karpathy guidelines missing")
	}
	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"integrations":{"karpathy":{"enabled":false}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if contains(load()) {
		t.Fatal("disabled Karpathy guidelines still loaded")
	}
	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"integrations":{"karpathy":{"enabled":true}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if !contains(load()) {
		t.Fatal("reenabled Karpathy guidelines missing")
	}
}

func TestLoadRulesAcrossProviders(t *testing.T) {
	root := t.TempDir()
	for _, provider := range []string{".claude", ".agents", ".cursor"} {
		dir := filepath.Join(root, provider, "rules")
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		content := "---\npaths:\n  - \"src/**/*.ts\"\n---\nUse TypeScript rule from " + provider
		if provider == ".cursor" {
			content = "---\nglobs: [\"src/**/*.ts\", \"*.tsx\"]\n---\nCursor rule"
		}
		if err := os.WriteFile(filepath.Join(dir, "rule.md"), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	target := filepath.Join(root, "src", "app", "page.ts")
	values, err := LoadForFile(root, target)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 3 {
		t.Fatalf("rules = %#v", values)
	}
}

func TestAlwaysApplyRule(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, ".cursor", "rules")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "always.mdc"), []byte("---\nalwaysApply: true\n---\nAlways"), 0644); err != nil {
		t.Fatal(err)
	}
	values, err := LoadForFile(root, filepath.Join(root, "anything.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 1 || !values[0].AlwaysApply {
		t.Fatalf("rules = %#v", values)
	}
}

func TestDiscoverIncludesNativeWorkspaceRules(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, ".cm", "rules")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "native.md")
	if err := os.WriteFile(path, []byte("---\nalwaysApply: true\n---\nNative CodeMCP rule"), 0600); err != nil {
		t.Fatal(err)
	}
	values, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 1 || values[0].Path != path || values[0].Source != ".cm" {
		t.Fatalf("native rules=%#v", values)
	}
}

func TestDiscoverForWorkspaceUsesSelectedProjectProvidersAndWorkspaceNativeFirst(t *testing.T) {
	workspaceRoot := t.TempDir()
	projectRoot := filepath.Join(workspaceRoot, "packages", "app")
	if err := os.MkdirAll(filepath.Join(projectRoot, ".agents", "rules"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projectRoot, ".agents", "rules", "project.md"), []byte("---\nalwaysApply: true\n---\nproject provider"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspaceRoot, ".agents", "rules"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, ".agents", "rules", "parent.md"), []byte("---\nalwaysApply: true\n---\nparent provider"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspaceRoot, ".cm", "rules"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, ".cm", "rules", "native.md"), []byte("---\nalwaysApply: true\n---\nworkspace native"), 0600); err != nil {
		t.Fatal(err)
	}
	values, err := DiscoverForWorkspace(projectRoot, workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 2 || values[0].Source != ".cm" || values[1].Source != ".agents" {
		t.Fatalf("rules=%#v", values)
	}
	for _, value := range values {
		if value.Content == "parent provider" {
			t.Fatalf("provider discovery walked above selected project: %#v", values)
		}
	}
}

func TestDiscoverWithUserForWorkspaceIgnoresLegacyProviderPolicyAndKeepsSourcePrecedence(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	if err := os.WriteFile(filepath.Join(configRoot, "config.json"), []byte(`{"integrations":{"karpathy":{"enabled":false}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	workspaceRoot := t.TempDir()
	home := t.TempDir()

	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(workspaceRoot, ".cm", "rules", "workspace.md"), "workspace native")
	write(filepath.Join(configRoot, "rules", "global.md"), "global native")
	write(filepath.Join(workspaceRoot, ".agents", "rules", "agents.md"), "agents provider")
	write(filepath.Join(workspaceRoot, ".newagent", "rules", "future.md"), "future provider")
	write(filepath.Join(home, ".agents", "rules", "home.md"), "home provider")

	disabled := false
	policy := instructionpolicy.DefaultConfig()
	policy.Sources["newagent"] = instructionpolicy.SourcePolicy{Rules: &disabled}
	values, err := DiscoverWithUserForWorkspace(workspaceRoot, workspaceRoot, home, policy)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 4 {
		t.Fatalf("rules=%#v", values)
	}
	want := []string{".cm", ".cm", ".agents", ".newagent"}
	for i, source := range want {
		if values[i].Source != source {
			t.Fatalf("rule %d=%#v want source=%q", i, values[i], source)
		}
	}
	for _, value := range values {
		if value.Content == "home provider" {
			t.Fatalf("home provider leaked into workspace-scoped discovery: %#v", values)
		}
	}
}

func TestRuleTraversalDepthBoundPreservesCompleteContent(t *testing.T) {
	root := t.TempDir()
	atLimit := filepath.Join(root, ".newagent", "rules", "one", "two", "three", "limit.md")
	beyond := filepath.Join(root, ".newagent", "rules", "one", "two", "three", "four", "beyond.md")
	body := strings.Repeat("a", 5000) + " end ✅"
	if err := os.MkdirAll(filepath.Dir(atLimit), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(atLimit, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(beyond), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(beyond, []byte("must not load"), 0o644); err != nil {
		t.Fatal(err)
	}

	values, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 1 || values[0].Path != atLimit || values[0].Content != body || !utf8.ValidString(values[0].Content) {
		t.Fatalf("bounded rules=%#v", values)
	}
}

func TestMatchUnconditionalAndScopedRules(t *testing.T) {
	root := t.TempDir()
	cases := []struct {
		name string
		rule Rule
		want bool
	}{
		{name: "plain rule", rule: Rule{Content: "always"}, want: true},
		{name: "explicit false without patterns", rule: Rule{Content: "always", AlwaysApply: false}, want: true},
		{name: "empty patterns", rule: Rule{Patterns: []string{}}, want: true},
		{name: "always with patterns", rule: Rule{AlwaysApply: true, Patterns: []string{"*.go"}}, want: true},
		{name: "scoped match", rule: Rule{Patterns: []string{"*.txt"}}, want: true},
		{name: "scoped non-match", rule: Rule{Patterns: []string{"*.go"}}, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Match(tc.rule, root, filepath.Join(root, "file.txt")); got != tc.want {
				t.Fatalf("Match(%#v)=%v want=%v", tc.rule, got, tc.want)
			}
		})
	}
}

func TestDiscoverReportsInvalidRuleSources(t *testing.T) {
	root := t.TempDir()
	rulesRoot := filepath.Join(root, ".cm", "rules")
	if err := os.MkdirAll(filepath.Dir(rulesRoot), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rulesRoot, []byte("not a directory"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := Discover(root)
	if err == nil || !strings.Contains(err.Error(), rulesRoot) {
		t.Fatalf("invalid native directory error=%v", err)
	}
	if err := os.Remove(rulesRoot); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, rulesRoot); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	_, err = Discover(root)
	if err == nil || !strings.Contains(err.Error(), "expected a real directory") {
		t.Fatalf("symlink root error=%v", err)
	}
}

func TestDiscoverPropagatesUnreadableRuleAndDirectory(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("permission failures are not reliably observable on this platform")
	}
	root := t.TempDir()
	providerDir := filepath.Join(root, ".agents", "rules")
	if err := os.MkdirAll(providerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(providerDir, "rule.md")
	if err := os.WriteFile(path, []byte("important rule"), 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o644) })
	_, err := Discover(root)
	if err == nil || !errors.Is(err, os.ErrPermission) || !strings.Contains(err.Error(), path) {
		t.Fatalf("rule read error=%v", err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(providerDir, "nested")
	if err := os.Mkdir(child, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(child, 0o755) })
	_, err = Discover(root)
	if err == nil || !errors.Is(err, os.ErrPermission) || !strings.Contains(err.Error(), child) {
		t.Fatalf("directory read error=%v", err)
	}
}

func TestDiscoverUserPropagatesReadErrors(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	rulesRoot := filepath.Join(configRoot, "rules")
	if err := os.WriteFile(rulesRoot, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := DiscoverUser(t.TempDir(), instructionpolicy.DefaultConfig())
	if err == nil || !strings.Contains(err.Error(), rulesRoot) {
		t.Fatalf("global rule error=%v", err)
	}
}

func TestDiscoverDeterministicOrderAndSkipsSymlinkedEntries(t *testing.T) {
	root := t.TempDir()
	native := filepath.Join(root, ".cm", "rules")
	provider := filepath.Join(root, ".agents", "rules")
	for _, dir := range []string{native, provider} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"z.md", "a.md"} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	outside := filepath.Join(t.TempDir(), "external.md")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(provider, "linked.md")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := os.Symlink(filepath.Dir(outside), filepath.Join(provider, "linked-dir")); err != nil {
		t.Fatal(err)
	}
	first, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	second, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{filepath.Join(native, "a.md"), filepath.Join(native, "z.md"), filepath.Join(provider, "a.md"), filepath.Join(provider, "z.md")}
	paths := make([]string, 0, len(first))
	for _, rule := range first {
		paths = append(paths, rule.Path)
	}
	if !reflect.DeepEqual(paths, want) || !reflect.DeepEqual(first, second) {
		t.Fatalf("discovery order=%#v want=%#v", paths, want)
	}
}
