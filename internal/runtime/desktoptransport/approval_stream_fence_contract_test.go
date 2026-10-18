//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"net"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopApprovalStreamAuthenticatedWorkspaceCursorAndExpiryFence(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })

	manager := approval.NewManager("approval-stream-fence")
	create := func(caller, workspace string) approval.Request {
		t.Helper()
		challenge, _, err := manager.CreateChallenge(approval.ChallengeInput{
			CallerID: caller, SessionHash: caller + "-secret-session", WorkspaceID: workspace,
			Source: "stream-contract", TargetTool: "run_command", GuardCode: controlguard.CodeExternalMutation,
			Arguments: map[string]any{"command": "git status", "workspace_id": workspace},
			Title:     caller,
		})
		if err != nil {
			t.Fatal(err)
		}
		request, _, err := manager.CreateRequest(challenge.ID, caller, workspace)
		if err != nil {
			t.Fatal(err)
		}
		return request
	}
	owned := create("owned-first", "ws_owned")
	foreign := create("foreign-first", "ws_foreign")
	expired := create("expired-first", "ws_owned")
	if _, err := manager.Cancel(expired.ID, "operator", "expired synthetic request"); err != nil {
		t.Fatal(err)
	}
	ownedNext := create("owned-next", "ws_owned")
	if _, err := manager.Deny(ownedNext.ID, "operator", "resolved"); err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Streams: StreamSources{Approvals: manager}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if credential == "" {
		t.Fatal("stream session was not authenticated")
	}

	subscribe := func(cursor uint64) (desktopprotocol.MessageKind, EventBatchPayload, GapPayload) {
		t.Helper()
		channel := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
		defer channel.Close()
		if socket, ok := channel.(net.Conn); ok {
			_ = socket.SetDeadline(time.Now().Add(3 * time.Second))
		}
		id := desktopprotocol.SubscriptionID(fmt.Sprintf("sub_%016x", cursor+1))
		if err := writeWireFrame(channel, wireFrame{Envelope: desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			SubscriptionID: id, Name: StreamApprovals,
			Payload: mustJSON(t, SubscribePayload{WorkspaceID: "ws_owned", Cursor: cursor, SnapshotLimit: 32}),
		}}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(channel)
		if err != nil {
			t.Fatal(err)
		}
		envelope := frame.Envelope
		if envelope.RunID != binding.RunID || envelope.TargetID != binding.TargetID ||
			envelope.SessionID != binding.SessionID || envelope.RuntimeID != binding.RuntimeID ||
			envelope.SubscriptionID != id || envelope.Name != StreamApprovals {
			t.Fatalf("approval stream escaped authenticated binding: %+v", envelope)
		}
		if envelope.Error != nil {
			if envelope.Kind != desktopprotocol.KindGap {
				t.Fatalf("unexpected stream error: %+v", envelope)
			}
			return envelope.Kind, EventBatchPayload{}, GapPayload{Reason: string(envelope.Error.Code)}
		}
		var batch EventBatchPayload
		var gap GapPayload
		if envelope.Kind == desktopprotocol.KindEventBatch {
			if err := json.Unmarshal(envelope.Payload, &batch); err != nil {
				t.Fatal(err)
			}
			for _, raw := range batch.Events {
				var event approval.Event
				if err := json.Unmarshal(raw, &event); err != nil {
					t.Fatal(err)
				}
				if event.WorkspaceID != "ws_owned" || event.SessionHash != "" {
					t.Fatalf("foreign or secret approval event leaked: %+v", event)
				}
				if event.RequestID == foreign.ID {
					t.Fatalf("foreign approval request leaked: %+v", event)
				}
			}
			if len(batch.State) > 0 {
				var state struct {
					Requests []approval.Request `json:"requests"`
				}
				if err := json.Unmarshal(batch.State, &state); err != nil {
					t.Fatal(err)
				}
				for _, value := range state.Requests {
					if value.WorkspaceID != "ws_owned" || value.Status != approval.StatusPending ||
						value.ID == expired.ID || value.ID == foreign.ID || value.SessionHash != "" {
						t.Fatalf("stale/foreign approval state leaked: %+v", value)
					}
				}
			}
		} else if envelope.Kind == desktopprotocol.KindGap {
			if err := json.Unmarshal(envelope.Payload, &gap); err != nil {
				t.Fatal(err)
			}
		} else {
			t.Fatalf("unexpected approval frame: %+v", envelope)
		}
		return envelope.Kind, batch, gap
	}
	kind, snapshot, _ := subscribe(0)
	if kind != desktopprotocol.KindEventBatch || !snapshot.Snapshot || snapshot.LatestSequence < 5 {
		t.Fatalf("missing approval snapshot: %+v", snapshot)
	}
	var state struct {
		Requests []approval.Request `json:"requests"`
	}
	if err := json.Unmarshal(snapshot.State, &state); err != nil {
		t.Fatal(err)
	}
	if len(state.Requests) != 1 || state.Requests[0].ID != owned.ID {
		t.Fatalf("approval snapshot kept non-pending requests: %+v", state)
	}
	kind, resumed, _ := subscribe(2)
	if kind != desktopprotocol.KindEventBatch || resumed.Snapshot || len(resumed.State) != 0 {
		t.Fatalf("cursor replay unexpectedly reset approval state: %+v", resumed)
	}
	kind, _, gap := subscribe(snapshot.LatestSequence + 1)
	if kind != desktopprotocol.KindGap && kind != desktopprotocol.KindEventBatch {
		t.Fatalf("invalid ahead-cursor response: %+v", gap)
	}
}
