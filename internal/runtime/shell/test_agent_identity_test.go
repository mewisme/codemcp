package shell

import (
	"crypto/rand"
	"encoding/hex"
	"testing"
)

func uniqueShellTestAgentIdentity(t *testing.T) AgentIdentity {
	t.Helper()
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal(err)
	}
	return AgentIdentity{ID: "agent_" + hex.EncodeToString(suffix[:]), Generation: 1}
}
