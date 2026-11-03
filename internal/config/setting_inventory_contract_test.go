package config

import (
	"slices"
	"strings"
	"testing"
)

func TestUniversalSettingInventoryCoversPersistedConfigSchema(t *testing.T) {
	want := []string{
		"transports.cloudflare.quick.enabled", "transports.cloudflare.managed.enabled", "transports.cloudflare.managed.token_env", "transports.cloudflare.auth.enabled", "transports.cloudflare.auth.legacy_bearer", "transports.cloudflare.auth.token_hash",
		"agent.default_backend", "agent.max_parallel",
		"attribution.commit", "attribution.pull_request",
		"transports.http.mcp.auth.enabled", "transports.http.mcp.auth.legacy_bearer", "transports.http.mcp.auth.token_hash",
		"explain.mode", "approval.semantic.critical_action", "approval.semantic.enabled", "approval.semantic.fail_mode", "approval.semantic.high_action",
		"approval.semantic.low_action", "approval.semantic.medium_action", "approval.semantic.minimum_confidence", "approval.semantic.provider", "approval.semantic.timeout_ms",
		"integrations.browser.enabled", "integrations.browser.minimized", "integrations.browser.path", "integrations.caveman.active", "integrations.caveman.mode", "integrations.codegraph.enabled", "integrations.codegraph.path",
		"integrations.chatgpt_web.connector_name", "integrations.chatgpt_web.enabled",
		"integrations.fanout.active", "integrations.fanout.mode", "integrations.karpathy.enabled", "integrations.ponytail.active", "integrations.ponytail.mode", "integrations.rtk.enabled", "integrations.rtk.path",
		"integrations.typesafe.enabled", "integrations.typesafe.model", "integrations.typesafe.timeout_ms",
		"permissions.allow_dirs", "permissions.mcp_config_read", "permissions.mcp_config_write",
		"notifications.approval.shell", "notifications.approval.enabled", "notifications.approval.pending",
		"notifications.approval.resolved", "notifications.approval.telegram",
		"notifications.completion.shell", "notifications.completion.enabled", "notifications.completion.telegram",
		"notifications.background_job.shell", "notifications.background_job.enabled", "notifications.background_job.telegram",
		"transports.http.security.allow_insecure", "transports.http.security.allow_unauthenticated_loopback", "transports.http.mcp.enabled", "transports.http.exposure.interfaces", "transports.http.exposure.mode", "transports.http.mcp.port",
		"shell.path", "shell.workspaces", "shell.execution.mode", "shell.environment.inherit", "shell.environment.names", "shell.environment.set",
		"shell.environment.unset", "shell.environment.path_prepend", "shell.environment.path_append",
		"telemetry.enabled",
		"telegram.allowed_user_ids", "telegram.enabled", "telegram.topics_enabled", "telegram.logs_mini_app.enabled",
		"transports.openai.admin.enabled", "transports.openai.admin.key", "transports.openai.admin.manage_access", "transports.openai.admin.organization_id", "transports.openai.admin.read_access",
		"transports.openai.admin.tenant_id", "transports.openai.admin.verified", "transports.openai.admin.workspace_id", "transports.openai.api_key",
		"transports.openai.control_plane_base_url", "transports.openai.enabled", "transports.openai.id", "transports.openai.organization_id",
	}
	got := make([]string, 0, len(fieldSpecs))
	for _, spec := range fieldSpecs {
		got = append(got, spec.Key)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("persisted setting inventory drifted\ngot=%v\nwant=%v", got, want)
	}
}

func TestUniversalSettingMetadataIsCompleteAndUnique(t *testing.T) {
	seen := map[string]bool{}
	for _, spec := range Settings() {
		if spec.Key == "" || seen[spec.Key] {
			t.Fatalf("invalid or duplicate setting identity %q", spec.Key)
		}
		seen[spec.Key] = true
		if spec.Domain == "" || spec.ApplicationOwner == "" {
			t.Fatalf("setting %q missing domain/application owner: %#v", spec.Key, spec)
		}
		if spec.Presentation == "" {
			t.Fatalf("setting %q missing presentation policy", spec.Key)
		}
		if spec.ValueRole == "" {
			t.Fatalf("setting %q missing configured/generated/derived/internal value role", spec.Key)
		}
		if !spec.InternalOnly && len(spec.ScopedCommands) == 0 && spec.ScopedExemption == "" {
			t.Fatalf("setting %q has neither scoped CLI facade nor explicit exemption", spec.Key)
		}
		if spec.InternalOnly {
			if spec.Readable || spec.Writable || spec.ReadKey != "" || spec.WriteKey != "" || spec.Presentation != SettingPresentationInternal {
				t.Fatalf("internal setting exposed public behavior: %#v", spec)
			}
		}
		if spec.Secret {
			if spec.Readable || spec.ConfiguredStateKey == "" {
				t.Fatalf("managed secret has unsafe read metadata: %#v", spec)
			}
			if spec.Presentation != SettingPresentationMaskedPreview {
				t.Fatalf("managed secret %q must use masked-preview presentation, got %q", spec.Key, spec.Presentation)
			}
			state, ok := SettingByKey(spec.ConfiguredStateKey)
			if !ok || !state.Readable || !state.Derived || state.Secret || state.InternalOnly {
				t.Fatalf("managed secret %q configured state %q is invalid: %#v ok=%t", spec.Key, spec.ConfiguredStateKey, state, ok)
			}
		}
		if spec.Writable && spec.WriteKey == "" {
			t.Fatalf("writable setting %q has no write identity", spec.Key)
		}
		if spec.Readable && spec.ReadKey == "" {
			t.Fatalf("readable setting %q has no read identity", spec.Key)
		}
		if spec.Selector != nil {
			if !strings.Contains(spec.Key, "[<id>]") || spec.Selector.Template != spec.Key || spec.Selector.Resource == "" || spec.Selector.InventoryOwner == "" || spec.Selector.CompletionOwner == "" || spec.Selector.IDValidator == "" || spec.Selector.IDEncoding == "" {
				t.Fatalf("dynamic selector metadata incomplete: %#v", spec)
			}
		}
	}
}

func TestTunnelAdminSettingRolesSeparateConfiguredInputsFromDerivedState(t *testing.T) {
	configured := []string{
		"transports.openai.admin.enabled",
		"transports.openai.admin.key",
		"transports.openai.admin.organization_id",
		"transports.openai.admin.workspace_id",
		"transports.openai.admin.tenant_id",
	}
	for _, key := range configured {
		spec, ok := SettingByKey(key)
		if !ok || spec.ValueRole != SettingValueConfigured || !spec.Writable || spec.Derived {
			t.Fatalf("configured input %q has invalid metadata: %#v ok=%t", key, spec, ok)
		}
	}
	derived := []string{
		"transports.openai.admin.key_configured",
		"transports.openai.admin.configured",
		"transports.openai.admin.verified",
		"transports.openai.admin.read_access",
		"transports.openai.admin.manage_access",
	}
	for _, key := range derived {
		spec, ok := SettingByKey(key)
		if !ok || spec.ValueRole != SettingValueDerived || spec.Writable || !spec.Derived {
			t.Fatalf("derived state %q has invalid metadata: %#v ok=%t", key, spec, ok)
		}
	}
	for _, key := range []string{"transports.http.mcp.auth.token", "transports.cloudflare.auth.token"} {
		spec, ok := SettingByKey(key)
		if !ok || spec.ValueRole != SettingValueGenerated {
			t.Fatalf("generated setting %q has invalid metadata: %#v ok=%t", key, spec, ok)
		}
	}
}

func TestTunnelAdminRegistryUsesOnlyNestedCurrentNamespace(t *testing.T) {
	for _, spec := range Settings() {
		if strings.HasPrefix(spec.Key, "transports.openai.admin_") {
			t.Fatalf("flat tunnel admin key remains in current registry: %q", spec.Key)
		}
	}
	for _, spec := range Fields() {
		if strings.HasPrefix(spec.Key, "transports.openai.admin_") {
			t.Fatalf("flat tunnel admin field remains in current config schema: %q", spec.Key)
		}
	}
}

func TestUniversalSettingManagedCredentialVocabulary(t *testing.T) {
	want := map[string]struct {
		state        string
		presentation SettingPresentationPolicy
		writable     bool
		rotatable    bool
		clearable    bool
		verifiable   bool
	}{
		"telegram.token":                   {state: "telegram.token_configured", presentation: SettingPresentationMaskedPreview, writable: true, clearable: true},
		"transports.http.mcp.auth.token":   {state: "transports.http.mcp.auth.token_configured", presentation: SettingPresentationMaskedPreview, rotatable: true},
		"transports.cloudflare.auth.token": {state: "transports.cloudflare.auth.token_configured", presentation: SettingPresentationMaskedPreview, rotatable: true},
		"integrations.typesafe.api_key":    {state: "integrations.typesafe.api_key_configured", presentation: SettingPresentationMaskedPreview, writable: true, clearable: true},
		"transports.openai.api_key":        {state: "transports.openai.api_key_configured", presentation: SettingPresentationMaskedPreview, writable: true, clearable: true},
		"transports.openai.admin.key":      {state: "transports.openai.admin.key_configured", presentation: SettingPresentationMaskedPreview, writable: true, clearable: true, verifiable: true},
		"llm.api_key":                      {state: "llm.api_key_configured", presentation: SettingPresentationMaskedPreview, writable: true, clearable: true},
	}
	for key, expected := range want {
		spec, ok := SettingByKey(key)
		if !ok || !spec.Secret {
			t.Fatalf("managed credential %q missing: %#v ok=%t", key, spec, ok)
		}
		if spec.ConfiguredStateKey != expected.state || spec.Presentation != expected.presentation || spec.Writable != expected.writable || spec.Rotatable != expected.rotatable || spec.Clearable != expected.clearable || spec.Verifiable != expected.verifiable {
			t.Fatalf("managed credential metadata mismatch for %q: %#v", key, spec)
		}
	}
	for _, hash := range []string{"transports.http.mcp.auth.token_hash", "transports.cloudflare.auth.token_hash"} {
		spec, ok := SettingByKey(hash)
		if !ok || !spec.InternalOnly || spec.Secret {
			t.Fatalf("storage hash %q became a user-managed secret: %#v ok=%t", hash, spec, ok)
		}
	}
	for _, spec := range SettingsByPrefix("auth") {
		if strings.HasSuffix(spec.Key, "_token_hash") || spec.Key == "transports.http.mcp.auth.token" {
			t.Fatalf("internal/write-only credential leaked into readable settings: %#v", spec)
		}
	}
}

func TestUniversalDynamicSettingCatalogIsFrozen(t *testing.T) {
	want := []string{
		"llm.providers[<id>].api_key", "llm.providers[<id>].api_key_configured", "llm.providers[<id>].auth_mode", "llm.providers[<id>].base_url",
		"llm.providers[<id>].core", "llm.providers[<id>].discovery", "llm.providers[<id>].model", "llm.providers[<id>].name", "llm.providers[<id>].protocol",
		"transports.openai.managed[<id>].description", "transports.openai.managed[<id>].name", "transports.openai.managed[<id>].organization_ids",
		"transports.openai.managed[<id>].tenant_ids", "transports.openai.managed[<id>].workspace_ids",
		"upstream.servers[<id>].allow_private_network", "upstream.servers[<id>].args", "upstream.servers[<id>].auth.scope",
		"upstream.servers[<id>].auth.type", "upstream.servers[<id>].bearer_token_env_var", "upstream.servers[<id>].command",
		"upstream.servers[<id>].cwd", "upstream.servers[<id>].disabled_tools", "upstream.servers[<id>].enabled",
		"upstream.servers[<id>].expose", "upstream.servers[<id>].idle_timeout_sec", "upstream.servers[<id>].name",
		"upstream.servers[<id>].tool_prefix", "upstream.servers[<id>].tools", "upstream.servers[<id>].transport",
		"upstream.servers[<id>].url",
	}
	var got []string
	for _, spec := range Settings() {
		if spec.Selector != nil {
			got = append(got, spec.Key)
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("dynamic setting catalog drifted\ngot=%v\nwant=%v", got, want)
	}
}

func TestUniversalDynamicSettingSelectorsAreUnambiguous(t *testing.T) {
	tests := []struct {
		key      string
		template string
		id       string
	}{
		{key: "upstream.servers[docs.v2].enabled", template: "upstream.servers[<id>].enabled", id: "docs.v2"},
		{key: "upstream.servers[docs%2Ev2].auth.type", template: "upstream.servers[<id>].auth.type", id: "docs.v2"},
		{key: "transports.openai.managed[tun_demo].description", template: "transports.openai.managed[<id>].description", id: "tun_demo"},
		{key: "llm.providers[ollama].model", template: "llm.providers[<id>].model", id: "ollama"},
		{key: "llm.providers[acme%2Ev2].base_url", template: "llm.providers[<id>].base_url", id: "acme.v2"},
	}
	for _, test := range tests {
		match, ok := MatchSettingSelector(test.key)
		if !ok || match.Spec.Key != test.template || match.ResourceID != test.id {
			t.Fatalf("selector %q => %#v ok=%t", test.key, match, ok)
		}
	}
	for _, invalid := range []string{
		"upstream.servers[<id>].enabled",
		"upstream.servers.docs.v2.enabled",
		"upstream.servers[].enabled",
		"upstream.servers[docs/v2].enabled",
		"upstream.servers[docs%2Fv2].enabled",
		"transports.openai.managed[<id>].name",
		"transports.openai.managed[].name",
		"mcp.profiles[default].enabled",
		"logs[default].level",
		"llm.providers[].model",
		"llm.providers[acme/v2].model",
		"llm.providers[acme%2Fv2].model",
	} {
		if match, ok := MatchSettingSelector(invalid); ok {
			t.Fatalf("invalid selector %q resolved to %#v", invalid, match)
		}
	}
}

func TestUniversalSettingRegistryDoesNotModelResourceCRUDOrGenericMCPProfiles(t *testing.T) {
	for _, spec := range Settings() {
		for _, forbidden := range []string{".create", ".delete", ".register", ".unregister"} {
			if strings.Contains(spec.Key, forbidden) {
				t.Fatalf("resource CRUD mislabeled as setting: %q", spec.Key)
			}
		}
		if strings.HasPrefix(spec.Key, "mcp.") {
			t.Fatalf("generic MCP profile setting introduced without a product domain: %q", spec.Key)
		}
	}
}
