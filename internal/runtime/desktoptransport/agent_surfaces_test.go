package desktoptransport

import (
	"encoding/json"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestAgentSurfaceRegistryPublishesNeutralAssociations(t *testing.T) {
	registry := NewAgentSurfaceRegistry()
	defer registry.Close()
	sub, initial := registry.SubscribeSnapshot("", 16)
	defer sub.Close()
	if initial.LatestSequence != 0 || len(initial.Surfaces) != 0 {
		t.Fatalf("initial=%#v", initial)
	}

	primaryID := desktopprotocol.SurfaceID("surface_1111111111111111")
	agentID := desktopprotocol.SurfaceID("surface_2222222222222222")
	if surface, err := registry.AcquirePrimary(primaryID); err != nil || surface.Owner != AgentSurfaceOwnerLauncherPrimary {
		t.Fatalf("primary=%#v err=%v", surface, err)
	}
	agent := managedagent.Snapshot{ID: "agent_1111111111111111", WorkspaceID: "ws_surface"}
	if surface, err := registry.AcquireAgent(agentID, agent); err != nil || surface.AgentID != agent.ID || surface.WorkspaceID != agent.WorkspaceID {
		t.Fatalf("agent surface=%#v err=%v", surface, err)
	}
	if _, err := registry.Release(agentID); err != nil {
		t.Fatal(err)
	}
	if _, err := registry.Fail(primaryID, "host_closed"); err != nil {
		t.Fatal(err)
	}

	var events []AgentSurfaceEvent
	for range 4 {
		events = append(events, <-sub.Events)
	}
	for index, event := range events {
		if event.Sequence != uint64(index+1) {
			t.Fatalf("event[%d]=%#v", index, event)
		}
	}
	if events[0].Surface.State != AgentSurfaceAcquired ||
		events[2].Surface.State != AgentSurfaceReleased ||
		events[3].Surface.State != AgentSurfaceFailed {
		t.Fatalf("events=%#v", events)
	}
	data, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	lower := strings.ToLower(string(data))
	for _, forbidden := range []string{"browser_tab", "browsertab", "cdp"} {
		if strings.Contains(lower, forbidden) {
			t.Fatalf("transport identity leaked: %s", data)
		}
	}
}

func TestAgentSurfaceSnapshotFiltersWorkspaceButKeepsCanonicalCursor(t *testing.T) {
	registry := NewAgentSurfaceRegistry()
	defer registry.Close()
	_, _ = registry.AcquirePrimary("surface_1111111111111111")
	_, _ = registry.AcquireAgent("surface_2222222222222222", managedagent.Snapshot{ID: "agent_1111111111111111", WorkspaceID: "ws_one"})
	_, _ = registry.AcquireAgent("surface_3333333333333333", managedagent.Snapshot{ID: "agent_2222222222222222", WorkspaceID: "ws_two"})

	sub, snapshot := registry.SubscribeSnapshot("ws_one", 16)
	defer sub.Close()
	if snapshot.LatestSequence != 3 || snapshot.OldestSequence != 1 || len(snapshot.Surfaces) != 1 ||
		snapshot.Surfaces[0].WorkspaceID != "ws_one" || len(snapshot.Events) != 1 || snapshot.Events[0].Sequence != 2 {
		t.Fatalf("snapshot=%#v", snapshot)
	}
}
