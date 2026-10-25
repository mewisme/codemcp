package tools

import (
	"strings"
	"testing"
)

func TestSemanticCallMessagePrivacyAndLifecycle(t *testing.T) {
	secret := "password=topsecret-token-123"
	for _, tc := range []struct{ tool, phase, status, want string }{
		{"read_text_file", "start", "", "Reading file"},
		{"read_text_file", "finish", "ok", "Read file"},
		{"run_command", "finish", "error", "Running shell command failed"},
		{"agent_reasoning", "finish", "cancelled", "Recording agent reasoning cancelled"},
		{"unknown_" + secret, "finish", "error", "Tool call failed"},
	} {
		t.Run(tc.tool+tc.phase+tc.status, func(t *testing.T) {
			observation := CallObservation{Tool: tc.tool, Phase: tc.phase, Status: tc.status, Message: secret, Raw: map[string]any{"arguments": map[string]any{"command": secret, "path": "/private/" + secret, "prompt": secret}, "result": secret, "error": secret}}
			got := SemanticCallMessage(observation)
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if strings.Contains(got, secret) {
				t.Fatal("sensitive text leaked")
			}
		})
	}
}

func TestSemanticCallMessageStructuredCount(t *testing.T) {
	got := SemanticCallMessage(CallObservation{Tool: "read_files", Phase: "start", Raw: map[string]any{"arguments": map[string]any{"paths": []any{"secret.pem", "password.txt"}}}})
	if got != "Reading files (2 requested)" {
		t.Fatalf("unexpected summary: %q", got)
	}
	got = SemanticCallMessage(CallObservation{Tool: "read_files", Phase: "finish", Status: "ok", Raw: map[string]any{"arguments": map[string]any{"paths": []any{"secret.pem", "password.txt"}}}})
	if got != "Read requested files (2 requested)" {
		t.Fatalf("unexpected completion summary: %q", got)
	}
}

func TestSemanticCallMessageSafeFileTarget(t *testing.T) {
	for _, tc := range []struct{ file, want string }{
		{"/home/user/project/desktop/src/index.tsx", "Read file index.tsx"},
		{"/home/user/project/.env", "Read file"},
		{"/home/user/project/private-key.pem", "Read file"},
		{"/home/user/project/password=topsecret.txt", "Read file"},
		{"/home/user/project/file with spaces.tsx", "Read file"},
	} {
		got := SemanticCallMessage(CallObservation{
			Tool: "read_text_file", Phase: "finish", Status: "ok",
			Raw: map[string]any{"arguments": map[string]any{"path": tc.file}},
		})
		if got != tc.want {
			t.Errorf("file %q: got %q, want %q", tc.file, got, tc.want)
		}
	}
}
