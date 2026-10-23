package shell

import "testing"

func TestPreserveBackgroundTerminalIntentAcrossConcurrentCleanup(t *testing.T) {
	tests := []struct {
		name      string
		current   BackgroundTerminalReason
		requested BackgroundTerminalReason
		want      BackgroundTerminalReason
	}{
		{name: "agent cleanup marks unfinished process", current: "", requested: BackgroundTerminalStopped, want: BackgroundTerminalStopped},
		{name: "shutdown intent survives agent cleanup", current: BackgroundTerminalShutdown, requested: BackgroundTerminalStopped, want: BackgroundTerminalShutdown},
		{name: "stop intent survives shutdown", current: BackgroundTerminalStopped, requested: BackgroundTerminalShutdown, want: BackgroundTerminalStopped},
		{name: "shutdown assigns missing intent", current: "", requested: BackgroundTerminalShutdown, want: BackgroundTerminalShutdown},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := preserveBackgroundTerminalIntent(tc.current, tc.requested); got != tc.want {
				t.Fatalf("terminal intent = %q, want %q", got, tc.want)
			}
		})
	}
}
