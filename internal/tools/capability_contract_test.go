package tools

import (
	"sort"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
)

func TestBuiltInToolsHaveCanonicalOperationIDs(t *testing.T) {
	runtime := NewRuntime()
	actual := map[string]bool{}
	for _, schema := range runtime.List() {
		actual[schema.Name] = true
		id, ok := capability.ForMCPTool(schema.Name)
		if !ok {
			t.Errorf("built-in MCP tool %q has no canonical operation ID", schema.Name)
			continue
		}
		if _, ok := capability.Lookup(id); !ok {
			t.Errorf("built-in MCP tool %q maps to unknown operation %q", schema.Name, id)
		}
	}

	var stale []string
	for _, spec := range capability.All() {
		for _, name := range spec.MCPTools {
			if !actual[name] {
				stale = append(stale, string(spec.ID)+": "+name)
			}
		}
	}
	if len(stale) > 0 {
		sort.Strings(stale)
		t.Fatalf("canonical MCP tool bindings missing from built-in runtime:\n  %s", strings.Join(stale, "\n  "))
	}
}

func TestCavemanLocalCapabilitiesAreReadOnly(t *testing.T) {
	for _, tc := range []struct {
		tool string
		id   capability.ID
	}{
		{"caveman_local_read", capability.IntegrationCavemanLocalRead},
		{"caveman_local_suggest", capability.IntegrationCavemanLocalSuggest},
	} {
		spec, ok := capability.Lookup(tc.id)
		if !ok || spec.Kind != capability.KindQuery || !spec.Effects.ReadOnly || !spec.Effects.Idempotent ||
			spec.Effects.OpenWorld || spec.Authorization != capability.AuthorizationAgent || spec.Risk != capability.RiskNone ||
			len(spec.MCPTools) != 1 || spec.MCPTools[0] != tc.tool {
			t.Errorf("local Caveman capability %s must be agent-only and read-only: %+v", tc.tool, spec)
		}
	}
}
