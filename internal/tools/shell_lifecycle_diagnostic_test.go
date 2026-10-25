package tools

import (
	"errors"
	"strings"
	"testing"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestClosedShellResourcesReturnSafeRecoveryDiagnostic(t *testing.T) {
	result := ErrorResult(errors.Join(shellruntime.ErrAgentResourcesClosed, errors.New("private-session-token-or-root")))
	if !result.IsError || result.StructuredContent == nil {
		t.Fatalf("missing closed-shell diagnostic: %#v", result)
	}
	payload, ok := result.StructuredContent.(errorDiagnosticResponse)
	if !ok {
		t.Fatalf("unexpected diagnostic payload: %#v", result.StructuredContent)
	}
	detail := payload.Error
	if detail.Code != "shell_resources_closed" || detail.ReasonCode != "execution_identity_closed" ||
		detail.Guard != "runtime.shell.lifecycle" || detail.Approvable || detail.Retryable ||
		detail.Recovery.Action != "use_fresh_execution_identity" {
		t.Fatalf("incorrect closed-shell recovery diagnostic: %+v", detail)
	}
	if len(result.Content) != 1 || !strings.Contains(result.Content[0].Text, "new claimed attempt") ||
		!strings.Contains(result.Content[0].Text, "fresh connection") {
		t.Fatalf("missing actionable text-only recovery: %#v", result.Content)
	}
	if strings.Contains(result.Content[0].Text, "private-session-token-or-root") {
		t.Fatalf("closed-shell diagnostic leaked underlying private error: %s", result.Content[0].Text)
	}
}
