package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestTransportSchemaV1PersistsCanonicalRootsAndIndependentAuth(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.HTTP.MCP.Auth.TokenHash = "http-hash"
	cfg.Integrations.Cloudflare.Auth.TokenHash = "cloudflare-hash"
	cfg.Tunnel.APIKey = "runtime-secret"
	cfg.Tunnel.Admin.Key = "admin-secret"
	cfg.Tunnel.Admin.WorkspaceID = "workspace-secret-scope"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(root, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	if document["schema_version"] != float64(ConfigSchemaVersion) {
		t.Fatalf("unexpected schema version: %v", document["schema_version"])
	}
	for _, retired := range []string{"http", "cloudflare", "tunnel"} {
		if _, ok := document[retired]; ok {
			t.Fatalf("legacy root %q survived canonical write", retired)
		}
	}
	transports, ok := document["transports"].(map[string]any)
	if !ok || transports["http"] == nil || transports["cloudflare"] == nil || transports["openai"] == nil {
		t.Fatalf("transport scope missing: %s", data)
	}
	if !strings.Contains(string(data), "http-hash") || !strings.Contains(string(data), "cloudflare-hash") {
		t.Fatal("independent transport authentication hashes were not persisted")
	}
	for _, secret := range []string{"runtime-secret", "admin-secret", "workspace-secret-scope", `"api_key"`} {
		if strings.Contains(string(data), secret) {
			t.Fatalf("raw transport secret or admin metadata leaked into config.json")
		}
	}
	if _, err := RedactedValueAt(cfg, "transports.cloudflare.auth.token_hash"); err != nil {
		t.Fatal(err)
	}
	redacted, err := RedactedTree(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cloudflare := redacted["transports"].(map[string]any)["cloudflare"].(map[string]any)["auth"].(map[string]any)
	if cloudflare["token_hash"] != RedactedValue {
		t.Fatal("cloudflare credential hash leaked through configuration view")
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Tunnel.APIKey != cfg.Tunnel.APIKey || loaded.Tunnel.Admin.Key != cfg.Tunnel.Admin.Key || loaded.HTTP.MCP.Auth.TokenHash != "http-hash" || loaded.Integrations.Cloudflare.Auth.TokenHash != "cloudflare-hash" {
		t.Fatal("transport state changed after save and load")
	}
}

func TestTransportSchemaV1MigratesLegacyWithPrivateBackup(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "config.json")
	before := []byte(`{"http":{"mcp":{"port":42501,"custom_http":"keep"}},"tunnel":{"enabled":false,"custom_openai":"keep"},"integrations":{"cloudflare":{"managed":{"token_env":"CF_TOKEN"}},"ponytail":{"active":false}},"user_extension":{"nested":"keep"}}`)
	if err := os.WriteFile(path, before, 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.HTTP.MCP.Port != 42501 || loaded.Integrations.Cloudflare.Managed.TokenEnv != "CM_SECRET_CF_TOKEN" || loaded.Integrations.Ponytail.Active {
		t.Fatal("released configuration values changed during migration")
	}
	backup := path + ".pre-transports-v1.bak"
	data, err := os.ReadFile(backup)
	if err != nil || string(data) != string(before) {
		t.Fatalf("legacy migration backup missing or changed: %v", err)
	}
	info, err := os.Stat(backup)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("migration backup permissions unsafe: %v", err)
	}
	migrated, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(migrated), `"tunnel":`) || strings.Contains(string(migrated), `"http": {`) && !strings.Contains(string(migrated), `"transports": {`) {
		t.Fatal("legacy root survived schema migration")
	}
	for _, kept := range []string{"custom_http", "custom_openai", "user_extension", "nested", "CF_TOKEN"} {
		if !strings.Contains(string(migrated), kept) {
			t.Fatalf("migration discarded custom data: %s", kept)
		}
	}
	if _, err := LoadAt(root); err != nil {
		t.Fatalf("canonical reload failed: %v", err)
	}
}

func TestTransportSchemaV1RejectsConflictsAndFutureVersions(t *testing.T) {
	for _, fixture := range []string{
		`{"schema_version":1,"transports":{"http":{}},"http":{"mcp":{}}}`,
		`{"schema_version":1,"transports":{"cloudflare":{}},"integrations":{"cloudflare":{}}}`,
		`{"schema_version":2,"transports":{"http":{}}}`,
		`{"schema_version":1,"transports":{"random":{}}}`,
		`{"schema_version":1,"transports":{"cloudflare":{"managed":{"token":"unsafe"}}}}`,
	} {
		var cfg Config
		if err := json.Unmarshal([]byte(fixture), &cfg); err == nil {
			t.Fatalf("accepted conflicting, unknown or unsafe schema: %s", fixture)
		}
	}
	root := t.TempDir()
	path := filepath.Join(root, "config.json")
	legacy := []byte(`{"http":{"mcp":{"port":42500}}}`)
	if err := os.WriteFile(path, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+".pre-transports-v1.bak", []byte("conflicting backup"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "conflict") {
		t.Fatalf("unsafe migration backup conflict was ignored: %v", err)
	}
	now, err := os.ReadFile(path)
	if err != nil || string(now) != string(legacy) {
		t.Fatal("conflicted migration rewrote original configuration")
	}
}

func TestTransportCanonicalSettingAliases(t *testing.T) {
	cfg := Default()
	cases := []struct{ old, canonical, value string }{
		{"http.mcp.port", "transports.http.mcp.port", "41234"},
		{"integrations.cloudflare.managed.token_env", "transports.cloudflare.managed.token_env", "CF_MANAGED_TOKEN"},
		{"tunnel.id", "transports.openai.id", "tunnel_legacy"},
	}
	for _, item := range cases {
		if CanonicalFieldKey(item.old) != item.canonical {
			t.Fatalf("%s alias is not canonical", item.old)
		}
		if err := SetValue(&cfg, item.old, item.value); err != nil {
			t.Fatalf("set old alias %s: %v", item.old, err)
		}
		got, err := RawValue(cfg, item.canonical)
		if err != nil || got != item.value {
			t.Fatalf("canonical read %s = %q, %v", item.canonical, got, err)
		}
		if spec, ok := SettingByKey(item.old); !ok || spec.Key != item.canonical {
			t.Fatalf("canonical spec missing for %s: %#v", item.old, spec)
		}
	}
	if match, ok := MatchSettingSelector("tunnel.managed[tun_abc].name"); !ok || match.ResourceID != "tun_abc" || match.Spec.Key != "transports.openai.managed[<id>].name" {
		t.Fatal("dynamic managed tunnel aliases do not resolve")
	}
}

func TestTransportSchemaV1DiagnosticsUseCanonicalKeys(t *testing.T) {
	cases := []struct {
		name   string
		change func(*Config)
		want   string
	}{
		{"invalid port", func(cfg *Config) { cfg.HTTP.MCP.Port = 0 }, "transports.http.mcp.port"},
		{"unexpected interfaces", func(cfg *Config) { cfg.HTTP.Exposure.Interfaces = []string{"eth0"} }, "transports.http.exposure.interfaces"},
		{"missing interfaces", func(cfg *Config) { cfg.HTTP.Exposure.Mode = ExposureInterfaces }, "transports.http.exposure.mode=interfaces"},
		{"invalid exposure", func(cfg *Config) { cfg.HTTP.Exposure.Mode = "unknown" }, "transports.http.exposure.mode"},
		{"missing loopback acknowledgement", func(cfg *Config) { cfg.HTTP.MCP.Auth.Enabled = false }, "transports.http.security.allow_unauthenticated_loopback=true"},
		{"unauthenticated network", func(cfg *Config) {
			cfg.HTTP.MCP.Auth.Enabled = false
			cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
			cfg.HTTP.Exposure.Mode = ExposureAll
		}, "transports.http.exposure.mode=none"},
		{"insecure exposure", func(cfg *Config) { cfg.HTTP.Exposure.Mode = ExposureAll }, "transports.http.security.allow_insecure=true"},
		{"network credential missing", func(cfg *Config) {
			cfg.HTTP.Exposure.Mode = ExposureAll
			cfg.HTTP.Security.AllowInsecure = true
			cfg.HTTP.MCP.Auth.TokenHash = ""
		}, "transports.http.mcp.auth.token_configured=true"},
		{"loopback credential missing", func(cfg *Config) { cfg.HTTP.MCP.Auth.TokenHash = "" }, "transports.http.mcp.auth.token_configured=false"},
	}
	legacyPath := regexp.MustCompile(`(^|[\s;:(])(?:http|tunnel|integrations\.cloudflare)\.[a-z_]`)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := Default()
			cfg.HTTP.MCP.Enabled = true
			cfg.Tunnel.Enabled = false
			cfg.HTTP.MCP.Auth.TokenHash = "configured"
			tc.change(&cfg)
			err := Validate(cfg)
			if err == nil || !strings.Contains(err.Error(), tc.want) || legacyPath.MatchString(err.Error()) {
				t.Fatalf("validation diagnostic must name canonical %q: %v", tc.want, err)
			}
		})
	}
	if warning := CleartextHTTPWarning(); !strings.Contains(warning, "transports.http.exposure.mode") || legacyPath.MatchString(warning) {
		t.Fatalf("cleartext warning is not canonical: %s", warning)
	}
}

func TestTransportSchemaV1LegacySelectorsAndHelpReportCanonicalKeys(t *testing.T) {
	aliases := map[string]string{
		"http.mcp.port":                         "transports.http.mcp.port",
		"http.mcp.auth.token":                   "transports.http.mcp.auth.token",
		"integrations.cloudflare.auth.token":    "transports.cloudflare.auth.token",
		"tunnel.admin.key":                      "transports.openai.admin.key",
		"server.allow_unauthenticated_loopback": "transports.http.security.allow_unauthenticated_loopback",
	}
	for old, key := range aliases {
		if got := CanonicalFieldKey(old); got != key {
			t.Fatalf("canonicalize %q = %q, want %q", old, got, key)
		}
		if spec, ok := SettingByKey(old); !ok || spec.Key != key {
			t.Fatalf("legacy selector %q lost canonical setting: %#v, %v", old, spec, ok)
		}
	}
	for _, key := range []string{"transports", "transports.http", "transports.http.exposure", "transports.http.mcp.auth", "transports.cloudflare", "transports.openai"} {
		info, err := Explain(key)
		if err != nil || info.Key != key || !info.Branch || info.Description == "Configuration subtree." {
			t.Fatalf("canonical help for %q = %#v, %v", key, info, err)
		}
	}
	if branch, err := Explain("http.exposure"); err != nil || branch.Key != "transports.http.exposure" {
		t.Fatalf("legacy help selector returned %#v, %v", branch, err)
	}
	for _, contract := range DefaultOnCapabilityContracts() {
		if CanonicalFieldKey(contract.Key) != contract.Key {
			t.Fatalf("default-on contract has legacy key %q", contract.Key)
		}
	}
	legacyPath := regexp.MustCompile(`(^|[\s;:(])(?:http|tunnel|integrations\.cloudflare)\.[a-z_]`)
	for _, spec := range Settings() {
		for _, value := range append(append([]string{spec.Key, spec.Description, spec.Details, spec.Guidance, spec.ReadKey, spec.WriteKey, spec.ConfiguredStateKey}, spec.Related...), spec.ScopedExemption) {
			if legacyPath.MatchString(value) {
				t.Fatalf("setting %q advertises legacy config path %q", spec.Key, value)
			}
		}
	}
}

func TestTransportSchemaV1ExposureDecodeReportsCanonicalPath(t *testing.T) {
	for _, payload := range []string{
		`{"http":{"exposure":{"mode":123}}}`,
		`{"schema_version":1,"transports":{"http":{"exposure":{"mode":123}}}}`,
	} {
		var cfg Config
		if err := json.Unmarshal([]byte(payload), &cfg); err == nil || !strings.Contains(err.Error(), "transports.http.exposure") {
			t.Fatalf("exposure decode diagnostic for %s = %v", payload, err)
		}
	}
}
