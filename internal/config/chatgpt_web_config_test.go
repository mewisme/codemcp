package config

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/integrations"
)

func TestChatGPTWebIntegrationDefaults(t *testing.T) {
	cfg := Default()
	if !cfg.Integrations.ChatGPTWeb.Enabled || !reflect.DeepEqual(cfg.Integrations.ChatGPTWeb.ConnectorName, []string{"CodeMCP"}) {
		t.Fatalf("chatgpt web defaults=%#v", cfg.Integrations.ChatGPTWeb)
	}
	for _, test := range []struct {
		key  string
		want string
	}{
		{"integrations.chatgpt_web.enabled", "true"},
		{"integrations.chatgpt_web.connector_name", "CodeMCP"},
	} {
		value, err := RawValue(cfg, test.key)
		if err != nil || value != test.want {
			t.Fatalf("%s=%q err=%v want=%q", test.key, value, err, test.want)
		}
	}
}

func TestChatGPTWebConfigValidation(t *testing.T) {
	tests := []struct {
		name    string
		mutate  func(*Config)
		wantErr string
	}{
		{name: "connector empty", mutate: func(cfg *Config) { cfg.Integrations.ChatGPTWeb.ConnectorName = nil }, wantErr: "connector_name"},
		{name: "connector whitespace", mutate: func(cfg *Config) { cfg.Integrations.ChatGPTWeb.ConnectorName = []string{"CodeMCP", " fallback "} }, wantErr: "connector_name"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			cfg := Default()
			cfg.HTTP.MCP.Auth.TokenHash = "test-token-hash"
			test.mutate(&cfg)
			err := Validate(cfg)
			if err == nil || !strings.Contains(err.Error(), test.wantErr) {
				t.Fatalf("Validate error=%v want contains %q", err, test.wantErr)
			}
		})
	}
}

func TestChatGPTWebConnectorPriorityAndLegacyConfig(t *testing.T) {
	cfg := Default()
	if err := SetValue(&cfg, "integrations.chatgpt_web.connector_name", "Primary,Secondary"); err != nil {
		t.Fatal(err)
	}
	want := []string{"Primary", "Secondary"}
	if !reflect.DeepEqual(cfg.Integrations.ChatGPTWeb.ConnectorName, want) {
		t.Fatalf("connector priority = %v, want %v", cfg.Integrations.ChatGPTWeb.ConnectorName, want)
	}
	value, err := RawValue(cfg, "integrations.chatgpt_web.connector_name")
	if err != nil || value != "Primary,Secondary" {
		t.Fatalf("raw value %q, %v", value, err)
	}
	if err := SetValueValidated(&cfg, "integrations.chatgpt_web.connector_name", `["Secondary","Primary"]`); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(cfg.Integrations.ChatGPTWeb.ConnectorName, []string{"Secondary", "Primary"}) {
		t.Fatalf("JSON connector priority = %v", cfg.Integrations.ChatGPTWeb.ConnectorName)
	}
	for _, source := range []string{
		`{"enabled":true,"connector_name":"Legacy"}`,
		`{"enabled":true,"connector_name":["Legacy"]}`,
	} {
		var decoded integrations.ChatGPTWeb
		if err := json.Unmarshal([]byte(source), &decoded); err != nil {
			t.Fatalf("parse connector config %q: %v", source, err)
		}
		if !reflect.DeepEqual(decoded.ConnectorName, []string{"Legacy"}) {
			t.Fatalf("legacy connector config %q yielded %v", source, decoded.ConnectorName)
		}
	}
}
