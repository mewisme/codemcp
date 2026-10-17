package app

import (
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestExecutionStatusVocabularyIsTerminalWithoutLogLeak(t *testing.T) {
	for _, test := range []struct {
		status string
		phase  statussync.Phase
	}{
		{shell.ExecutionStatusRunning, statussync.PhaseRunning},
		{shell.ExecutionStatusSuccess, statussync.PhaseStopped},
		{shell.ExecutionStatusCancelled, statussync.PhaseStopped},
		{shell.ExecutionStatusFailed, statussync.PhaseFailed},
		{shell.ExecutionStatusTimedOut, statussync.PhaseFailed},
		{shell.ExecutionStatusInterrupted, statussync.PhaseFailed},
	} {
		t.Run(test.status, func(t *testing.T) {
			value, err := ProjectExecutionStatus("run_a", shell.ExecutionInfo{
				ID: "exec_one", WorkspaceID: "ws_one", Status: test.status,
				Command: "private token", CWD: "/private/home",
			}, time.Now().UTC())
			if err != nil {
				t.Fatal(err)
			}
			if value.Target.Phase != test.phase {
				t.Fatalf("phase = %s, want %s", value.Target.Phase, test.phase)
			}
			if value.Target.Details != nil || value.Target.OperationID != "" || value.Target.ReasonCode != "" {
				t.Fatalf("execution compact status includes diagnostics: %#v", value)
			}
		})
	}
}
