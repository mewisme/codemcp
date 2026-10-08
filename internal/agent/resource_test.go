package agent

import (
	"strings"
	"testing"
)

func TestAttemptResourceKeyKeepsPublicAgentIdentityAndStrictGeneration(t *testing.T) {
	id := ID("agent_1234567890abcdef")
	for _, generation := range []uint64{1, 2, 3, 10, 16} {
		key := AttemptResourceKey(id, generation)
		got, attempt, err := ParseAttemptResourceKey(key)
		if err != nil || got != id || attempt != generation {
			t.Fatalf("round trip %q: id=%q generation=%d err=%v", key, got, attempt, err)
		}
	}
	if AttemptResourceKey(id, 1) != string(id) || AttemptResourceKey(id, 2) == string(id) {
		t.Fatal("physical resource keys did not separate retry attempts")
	}
	for _, bad := range []string{"", "fake-agent", "agent_1234567890abcdef.attempt.0", "agent_1234567890abcdef.attempt.1", "agent_1234567890abcdef.attempt.02", "agent_1234567890abcdef.attempt.-2", "agent_1234567890abcdef.attempt." + strings.Repeat("9", 40)} {
		if _, _, err := ParseAttemptResourceKey(bad); err == nil {
			t.Fatalf("invalid physical resource key accepted: %q", bad)
		}
	}
}
