//go:build linux

package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

type desktopManagedAgentBackend struct {
	phases map[managedagent.ID]managedagent.BackendPhase
	sends  int
}

func (backend *desktopManagedAgentBackend) ID() managedagent.BackendID { return "desktop-offline" }
func (backend *desktopManagedAgentBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 4}}, nil
}
func (backend *desktopManagedAgentBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	if err := managedagent.ValidateBackendSpawnRequest(request); err != nil {
		return nil, err
	}
	backend.phases[request.AgentID] = managedagent.BackendPhaseWorking
	return request.AgentID, nil
}
func (backend *desktopManagedAgentBackend) Snapshot(_ context.Context, handle managedagent.Handle) (managedagent.BackendSnapshot, error) {
	id, ok := handle.(managedagent.ID)
	if !ok {
		return managedagent.BackendSnapshot{}, errors.New("invalid synthetic handle")
	}
	phase, ok := backend.phases[id]
	if !ok {
		return managedagent.BackendSnapshot{}, errors.New("unknown synthetic handle")
	}
	return managedagent.BackendSnapshot{Phase: phase}, nil
}
func (backend *desktopManagedAgentBackend) Send(_ context.Context, handle managedagent.Handle, message managedagent.Message) error {
	if err := message.Validate(); err != nil {
		return err
	}
	backend.sends++
	backend.phases[handle.(managedagent.ID)] = managedagent.BackendPhaseWorking
	return nil
}
func (backend *desktopManagedAgentBackend) Cancel(context.Context, managedagent.Handle) error {
	return nil
}
func (backend *desktopManagedAgentBackend) Close(context.Context, managedagent.Handle) error {
	return nil
}

func TestDesktopManagedAgentAuthenticatedOfflineLifecycle(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	workspaces := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	registered, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	backend := &desktopManagedAgentBackend{phases: make(map[managedagent.ID]managedagent.BackendPhase)}
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{DefaultBackend: backend.ID(), PollInterval: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindManagedAgentOperations(dispatcher, application.NewManagedAgentService(manager, workspaces)); err != nil {
		t.Fatal(err)
	}
	ops := []capability.ID{
		capability.ManagedAgentList, capability.ManagedAgentGet, capability.ManagedAgentSpawn,
		capability.ManagedAgentReasoning,
		capability.ManagedAgentSend, capability.ManagedAgentWait, capability.ManagedAgentCancel,
	}
	for _, op := range ops {
		spec, exists := capability.Lookup(op)
		surface, visible := spec.Surface(capability.SurfaceDesktop)
		if !exists || !visible || surface.State == capability.SurfaceExempt || !dispatcher.Bound(op) {
			t.Fatalf("%s has no canonical Desktop Go owner", op)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	index := uint64(0)
	invoke := func(op capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		index++
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: desktopprotocol.RequestID("req_" + hexRequestSuffix(index)),
			Name:      string(op), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		if conn, ok := control.(net.Conn); ok {
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.Kind != desktopprotocol.KindResponse || response.Envelope.RequestID != request.RequestID {
			t.Fatalf("incorrect authenticated response: %+v", response.Envelope)
		}
		return response.Envelope
	}
	empty := invoke(capability.ManagedAgentList, map[string]any{"workspace_id": registered.ID}, false)
	if empty.Error != nil {
		t.Fatalf("empty list: %+v", empty.Error)
	}
	var initial []managedagent.Snapshot
	if err := json.Unmarshal(empty.Payload, &initial); err != nil || len(initial) != 0 {
		t.Fatalf("initial list=%v err=%v", initial, err)
	}
	invalid := invoke(capability.ManagedAgentSpawn, map[string]any{"workspace_id": "ws_missing", "prompt": "offline"}, false)
	if invalid.Error == nil {
		t.Fatal("unregistered workspace reached agent backend")
	}
	spawn := invoke(capability.ManagedAgentSpawn, map[string]any{"workspace_id": registered.ID, "prompt": "offline deterministic work"}, false)
	if spawn.Error != nil {
		t.Fatalf("spawn: %+v", spawn.Error)
	}
	var spawned managedagent.Snapshot
	if err := json.Unmarshal(spawn.Payload, &spawned); err != nil || spawned.WorkspaceID != registered.ID || spawned.ID == "" {
		t.Fatalf("spawn result=%+v err=%v", spawned, err)
	}
	list := invoke(capability.ManagedAgentList, map[string]any{"workspace_id": registered.ID}, false)
	if list.Error != nil {
		t.Fatalf("list: %+v", list.Error)
	}
	var agents []managedagent.Snapshot
	if err := json.Unmarshal(list.Payload, &agents); err != nil || len(agents) != 1 || agents[0].ID != spawned.ID {
		t.Fatalf("list agents=%+v err=%v", agents, err)
	}
	get := invoke(capability.ManagedAgentGet, map[string]any{"agent_id": spawned.ID}, false)
	if get.Error != nil {
		t.Fatalf("get: %+v", get.Error)
	}
	var current managedagent.Snapshot
	if err := json.Unmarshal(get.Payload, &current); err != nil || current.ID != spawned.ID {
		t.Fatalf("get result=%+v err=%v", current, err)
	}
	reasoning := invoke(capability.ManagedAgentReasoning, map[string]any{"agent_id": spawned.ID, "after_sequence": 0}, false)
	if reasoning.Error != nil {
		t.Fatalf("reasoning read: %+v", reasoning.Error)
	}
	var reasoningPage managedagent.ReasoningPage
	if err := json.Unmarshal(reasoning.Payload, &reasoningPage); err != nil || reasoningPage.LatestSequence != 0 || !reasoningPage.HistoryComplete || len(reasoningPage.Entries) != 0 {
		t.Fatalf("reasoning page=%+v err=%v", reasoningPage, err)
	}
	invalidReasoning := invoke(capability.ManagedAgentReasoning, map[string]any{"agent_id": spawned.ID, "timeout_ms": 10001}, false)
	if invalidReasoning.Error == nil {
		t.Fatal("unbounded reasoning read was accepted")
	}
	backend.phases[spawned.ID] = managedagent.BackendPhaseIdle
	wait := invoke(capability.ManagedAgentWait, map[string]any{"agent_id": spawned.ID, "after_revision": current.Revision, "timeout_ms": 1000}, false)
	if wait.Error != nil {
		t.Fatalf("wait: %+v", wait.Error)
	}
	var idle managedagent.Snapshot
	if err := json.Unmarshal(wait.Payload, &idle); err != nil || idle.State != managedagent.StateIdle || idle.Revision <= current.Revision {
		t.Fatalf("wait idle=%+v err=%v", idle, err)
	}
	send := invoke(capability.ManagedAgentSend, map[string]any{"agent_id": spawned.ID, "message": "continue offline"}, false)
	if send.Error != nil || backend.sends != 1 {
		t.Fatalf("send=%+v calls=%d", send.Error, backend.sends)
	}
	malformed := invoke(capability.ManagedAgentWait, map[string]any{"agent_id": spawned.ID, "timeout_ms": 10001}, false)
	if malformed.Error == nil {
		t.Fatal("unbounded wait was accepted")
	}
	unknown := invoke(capability.ManagedAgentGet, map[string]any{"agent_id": "agent_aaaaaaaaaaaaaaaa"}, false)
	if unknown.Error == nil {
		t.Fatal("unknown agent was accepted")
	}
	unconfirmedCancel := invoke(capability.ManagedAgentCancel, map[string]any{"agent_id": spawned.ID}, false)
	if unconfirmedCancel.Error == nil || unconfirmedCancel.Error.Code != desktopprotocol.ErrorInvalidArgument {
		t.Fatal("unconfirmed managed agent cancellation reached Go owner")
	}
	cancel := invoke(capability.ManagedAgentCancel, map[string]any{"agent_id": spawned.ID}, true)
	if cancel.Error != nil {
		t.Fatalf("cancel: %+v", cancel.Error)
	}
	var cancelled managedagent.Snapshot
	if err := json.Unmarshal(cancel.Payload, &cancelled); err != nil || cancelled.State != managedagent.StateCancelled {
		t.Fatalf("cancelled=%+v err=%v", cancelled, err)
	}
	late := invoke(capability.ManagedAgentSend, map[string]any{"agent_id": spawned.ID, "message": "late"}, false)
	if late.Error == nil || backend.sends != 1 {
		t.Fatalf("terminal send reached backend: %+v", late.Error)
	}
}

func hexRequestSuffix(sequence uint64) string {
	const digits = "0123456789abcdef"
	var encoded [16]byte
	for i := len(encoded) - 1; i >= 0; i-- {
		encoded[i] = digits[sequence&15]
		sequence >>= 4
	}
	return string(encoded[:])
}
