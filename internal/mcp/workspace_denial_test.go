package mcp

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWorkspaceScopeDenialsExposeSafeRecoveryWithoutAuthorizationDetail(t *testing.T) {
	for _, test := range []struct {
		name    string
		message string
		uri     string
	}{
		{"prompt", "prompt workspace access denied", ""},
		{"resource", "Resource access denied", "codemcp://workspace/ws_example/overview"},
	} {
		t.Run(test.name, func(t *testing.T) {
			denied := WorkspaceScopeDeniedError(test.message, test.uri)
			if denied.Code != ErrInvalidParams || denied.Message != test.message {
				t.Fatalf("protocol shape changed: %+v", denied)
			}
			value, ok := denied.Data.(map[string]any)
			if !ok || value["code"] != "workspace_scope_denied" || value["reason_code"] != "workspace_access_denied" || value["approvable"] != false || value["retryable"] != false {
				t.Fatalf("missing safe denial code: %#v", denied.Data)
			}
			recovery, ok := value["recovery"].(map[string]string)
			if !ok || recovery["action"] != "use_authorized_workspace" || recovery["suggestion"] == "" {
				t.Fatalf("missing recovery: %#v", denied.Data)
			}
			serialized, err := json.Marshal(denied)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(serialized), "owner_token") || strings.Contains(string(serialized), "private_workspace") {
				t.Fatalf("denial exposed authorization internals: %s", serialized)
			}
			if test.uri != "" && value["uri"] != test.uri {
				t.Fatalf("resource URI lost: %#v", value)
			}
		})
	}
}
