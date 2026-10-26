package diagnostic

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestErrorStructuredMultilineAndUnwrap(t *testing.T) {
	details := []string{"First condition; second condition", "Do not expose credentials."}
	actions := []Action{{Title: "Restrict access", Command: "cm transport http exposure mode none"}}
	err := New("HTTP security", "Explicit acknowledgement required", details, actions)
	details[0] = "mutated"
	actions[0].Command = "mutated"
	var typed *Error
	if !errors.As(err, &typed) {
		t.Fatalf("New returned %T, want *diagnostic.Error", err)
	}
	if typed.Title != "HTTP security" || typed.Summary != "Explicit acknowledgement required" || typed.Details[0] != "First condition; second condition" || typed.Actions[0].Command != "cm transport http exposure mode none" {
		t.Fatalf("constructor did not preserve structured data: %#v", typed)
	}
	secretCause := errors.New("private-token-value")
	typed.Cause = secretCause
	if !errors.Is(fmt.Errorf("validation: %w", err), secretCause) || typed.Unwrap() != secretCause {
		t.Fatal("wrapped diagnostic does not unwrap its cause")
	}
	want := strings.Join([]string{
		"HTTP security",
		"Explicit acknowledgement required",
		"Details:",
		"  - First condition; second condition",
		"  - Do not expose credentials.",
		"Actions:",
		"  - Restrict access",
		"    cm transport http exposure mode none",
	}, "\n")
	if got := err.Error(); got != want || strings.Contains(got, "private-token-value") {
		t.Fatalf("diagnostic text mismatch or leaked cause:\n%s", got)
	}
}

func TestErrorEmptyAndOptionalFields(t *testing.T) {
	var absent *Error
	if absent.Error() != "<nil>" || absent.Unwrap() != nil {
		t.Fatal("nil receiver must be safe")
	}
	if got := (&Error{}).Error(); got != "diagnostic error" {
		t.Fatalf("empty diagnostic = %q", got)
	}
	err := &Error{Summary: "Cause stays private", Details: []string{"", "Single detail"}, Actions: []Action{{}, {Command: "cm transport http status"}}}
	want := "Cause stays private\nDetails:\n  - Single detail\nActions:\n    cm transport http status"
	if got := err.Error(); got != want {
		t.Fatalf("optional fields rendered incorrectly: %q", got)
	}
}
