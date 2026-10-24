package shell

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/controlplane"
)

func policyEnvironmentFixture(t *testing.T) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
}

func policyEnvironmentMap(entries []string) map[string]string {
	result := make(map[string]string, len(entries))
	for _, entry := range entries {
		name, value, ok := strings.Cut(entry, "=")
		if ok {
			result[name] = value
		}
	}
	return result
}

func policyAgentContext(t *testing.T, id string) context.Context {
	t.Helper()
	identity := AgentIdentity{ID: id, Generation: 1}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("cleanup agent: %v", err)
		}
	})
	return WithAgentIdentity(context.Background(), identity)
}

func TestEffectiveShellEnvironmentPolicyInheritance(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("POLICY_INCLUDED", "visible")
	t.Setenv("POLICY_EXCLUDED", "excluded")
	for _, tc := range []struct {
		name     string
		policy   AgentSandboxEnvironmentPolicy
		included bool
		excluded bool
	}{
		{"all", AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll}, true, true},
		{"none", AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone}, false, false},
		{"selected", AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritSelected, Names: []string{"POLICY_INCLUDED"}}, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, tc.policy)
			if err != nil {
				t.Fatal(err)
			}
			vars := policyEnvironmentMap(spec.values)
			_, included := vars["POLICY_INCLUDED"]
			_, excluded := vars["POLICY_EXCLUDED"]
			if included != tc.included || excluded != tc.excluded {
				t.Fatalf("inherit=%q included=%t excluded=%t", tc.name, included, excluded)
			}
			if vars["CI"] != "true" || vars["PAGER"] != "cat" || vars["GIT_PAGER"] != "cat" {
				t.Fatalf("missing safe developer defaults: %#v", vars)
			}
			if vars[configformat.EnvConfigDir] != configformat.RootPath() {
				t.Fatalf("developer config root changed: %q", vars[configformat.EnvConfigDir])
			}
		})
	}
}

func TestEffectiveShellEnvironmentPolicySetUnsetAndHostSnapshot(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("POLICY_HOST", "snapshot")
	t.Setenv("POLICY_NESTED", "${POLICY_HOST}")
	t.Setenv("POLICY_REMOVE", "from-host")
	policy := AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"POLICY_HOST", "POLICY_REMOVE"},
		Set: map[string]string{
			"POLICY_HOST":    "changed",
			"POLICY_JOINED":  "left-${POLICY_HOST}-right",
			"POLICY_LITERAL": "plaintext",
			"POLICY_ONCE":    "${POLICY_NESTED}",
			"POLICY_UNKNOWN": "${POLICY_NOT_PRESENT}",
			"CI":             "custom",
		},
		Unset: []string{"POLICY_REMOVE", "POLICY_LITERAL"},
	}
	spec, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, policy)
	if err != nil {
		t.Fatal(err)
	}
	vars := policyEnvironmentMap(spec.values)
	for name, want := range map[string]string{
		"POLICY_HOST": "changed", "POLICY_JOINED": "left-snapshot-right",
		"POLICY_ONCE": "${POLICY_HOST}", "POLICY_UNKNOWN": "", "CI": "custom",
	} {
		if vars[name] != want {
			t.Errorf("%s=%q want=%q", name, vars[name], want)
		}
	}
	for _, name := range []string{"POLICY_REMOVE", "POLICY_LITERAL"} {
		if _, exists := vars[name]; exists {
			t.Errorf("unset %s survived", name)
		}
	}
	original := append([]string(nil), spec.values...)
	policy.Set["POLICY_JOINED"] = "replaced"
	policy.Names[0] = "POLICY_UNKNOWN"
	policy.Unset[0] = "POLICY_JOINED"
	t.Setenv("POLICY_HOST", "later")
	if !reflect.DeepEqual(spec.values, original) {
		t.Fatal("effective environment changed after policy mutation")
	}
	if policyEnvironmentMap(spec.values)["POLICY_JOINED"] != "left-snapshot-right" {
		t.Fatal("effective environment retained mutable policy data")
	}
}

func TestEffectiveShellEnvironmentPolicyPathOrderingAndDeduplication(t *testing.T) {
	policyEnvironmentFixture(t)
	root := t.TempDir()
	provider := filepath.Join(root, "provider")
	prepend := filepath.Join(root, "prepend")
	inherited := filepath.Join(root, "inherited")
	appendPath := filepath.Join(root, "append")
	t.Setenv("PATH", inherited)
	t.Setenv("POLICY_TOOL_ROOT", root)
	policy := AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"PATH"},
		PathPrepend: []string{
			"${POLICY_TOOL_ROOT}/prepend", provider,
		},
		PathAppend: []string{appendPath, inherited},
	}
	spec, err := shellEnvironmentForExecutionWithPolicy(context.Background(), []string{provider}, policy)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{provider, prepend, inherited, appendPath}
	if got := filepath.SplitList(policyEnvironmentMap(spec.values)["PATH"]); !reflect.DeepEqual(got, want) {
		t.Fatalf("PATH=%q want=%q", got, want)
	}
}

func TestEffectiveShellEnvironmentPolicyAgentOverridesAndApprovalGuard(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("POLICY_TOKEN", "deliberate-exposure")
	t.Setenv("HOME", t.TempDir())
	t.Setenv(controlplane.ToolContextEnv, "spoof")
	t.Setenv(controlplane.ControlApprovalEnv, "spoof")
	t.Setenv("npm_config_userconfig", "/host/npmrc")
	ctx := policyAgentContext(t, "agent_b111111111111111")
	ctx = controlguard.WithApproval(ctx, controlguard.Approval{Capability: "trusted-approval"})
	spec, err := shellEnvironmentForExecutionWithPolicy(ctx, nil, AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll})
	if err != nil {
		t.Fatal(err)
	}
	vars := policyEnvironmentMap(spec.values)
	if vars["POLICY_TOKEN"] != "deliberate-exposure" {
		t.Fatal("explicit host inheritance did not include deliberate host value")
	}
	if vars["HOME"] != filepath.Join(spec.agentRoot, "home") || !pathWithinRoot(vars["TMPDIR"], spec.agentRoot) {
		t.Fatalf("agent runtime paths escaped private root: root=%q home=%q tmp=%q", spec.agentRoot, vars["HOME"], vars["TMPDIR"])
	}
	if vars[controlplane.ToolContextEnv] != "1" {
		t.Fatalf("tool context spoofed: %q", vars[controlplane.ToolContextEnv])
	}
	if _, ok := vars[controlplane.ControlApprovalEnv]; ok {
		t.Fatal("approval capability leaked to agent")
	}
	if vars[configformat.EnvConfigDir] != filepath.Join(spec.agentRoot, "home", ".cm") {
		t.Fatal("agent config root overwritten")
	}
	if _, forwarded := vars["npm_config_userconfig"]; forwarded {
		t.Fatal("lowercase host npm configuration bypassed agent override")
	}
}

func TestEffectiveShellEnvironmentPolicyRejectsReservedAndMalformedValues(t *testing.T) {
	policyEnvironmentFixture(t)
	for _, tc := range []AgentSandboxEnvironmentPolicy{
		{Set: map[string]string{"CM_TOOL_CONTEXT": "no"}},
		{Set: map[string]string{"CM_CONTROL_APPROVAL": "spoof"}},
		{Set: map[string]string{"GIT_CONFIG_GLOBAL": "/host"}},
		{Set: map[string]string{"USERPROFILE": "/host"}},
		{Unset: []string{"APPDATA"}},
		{Set: map[string]string{"SAFE": "${CM_CONTROL_APPROVAL}"}},
		{PathPrepend: []string{"${CM_CONFIG_DIR}/bin"}},
		{Set: map[string]string{"SAFE": "bad\x00value"}},
		{PathAppend: []string{"bad\x00entry"}},
	} {
		if err := tc.Validate(); err == nil {
			t.Errorf("unsafe environment policy accepted: %#v", tc)
		}
		if _, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, tc); err == nil {
			t.Errorf("unsafe effective environment constructed: %#v", tc)
		}
	}
	t.Setenv(controlplane.ControlApprovalEnv, "untrusted-host")
	spec, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{controlplane.ControlApprovalEnv, controlplane.ToolContextEnv, "PATH"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := policyEnvironmentMap(spec.values)[controlplane.ControlApprovalEnv]; ok {
		t.Fatal("selected inheritance forwarded approval")
	}
}

func TestEffectiveShellEnvironmentPolicyDefaultCompatibilityAndDeterminism(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("POLICY_SECRET", "not-forwarded-by-default")
	ctx := policyAgentContext(t, "agent_b222222222222222")
	defaultEnv, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, present := policyEnvironmentMap(defaultEnv.values)["POLICY_SECRET"]; present {
		t.Fatal("legacy agent allowlist changed")
	}
	explicitEnv, err := shellEnvironmentForExecutionWithPolicy(ctx, nil, AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone})
	if err != nil {
		t.Fatal(err)
	}
	for _, entries := range [][]string{defaultEnv.values, explicitEnv.values} {
		for i := 1; i < len(entries); i++ {
			a, _, _ := strings.Cut(entries[i-1], "=")
			b, _, _ := strings.Cut(entries[i], "=")
			if strings.ToUpper(a) > strings.ToUpper(b) {
				t.Fatalf("environment not deterministic: %q before %q", a, b)
			}
		}
	}
	another, err := shellEnvironmentForExecutionWithPolicy(ctx, nil, AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone})
	if err != nil || !reflect.DeepEqual(explicitEnv.values, another.values) {
		t.Fatalf("same snapshot and policy yielded different environment: %v", err)
	}
}

func TestEffectiveShellEnvironmentPolicyWindowsNameLookup(t *testing.T) {
	host := map[string]environmentValue{
		normalizeShellEnvironmentName("Path", true): {name: "Path", value: "C:\\Tools"},
	}
	if entry, ok := lookupShellEnvironmentForPlatform(host, "pAtH", true); !ok || entry.value != "C:\\Tools" {
		t.Fatalf("case insensitive Windows PATH lookup: %#v %t", entry, ok)
	}
	if _, ok := lookupShellEnvironmentForPlatform(host, "pAtH", false); ok {
		t.Fatal("Unix lookup became case insensitive")
	}
	if runtime.GOOS == "windows" {
		if err := (AgentSandboxEnvironmentPolicy{Set: map[string]string{"Path": "a", "PATH": "b"}}).Validate(); err == nil {
			t.Fatal("case-insensitive duplicate Windows variables accepted")
		}
	}
}

func TestEffectiveShellEnvironmentPolicyUnsetPath(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("PATH", filepath.Join(t.TempDir(), "bin"))
	spec, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritAll,
		Unset:   []string{"PATH"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := policyEnvironmentMap(spec.values)["PATH"]; exists {
		t.Fatal("unset PATH persisted")
	}
}

func TestEffectiveShellEnvironmentPolicyDoesNotModifyHostProcess(t *testing.T) {
	policyEnvironmentFixture(t)
	t.Setenv("POLICY_HOST_STABLE", "original")
	_, err := shellEnvironmentForExecutionWithPolicy(context.Background(), nil, AgentSandboxEnvironmentPolicy{
		Set: map[string]string{"POLICY_HOST_STABLE": "replacement"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("POLICY_HOST_STABLE") != "original" {
		t.Fatal("host environment was mutated")
	}
}
