//go:build linux

package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/upstream"
)

type offlineToolsClient struct {
	connects int
	reads    int
	closes   int
}

func (c *offlineToolsClient) Connect(context.Context, upstream.Server) error {
	c.connects++
	return nil
}
func (c *offlineToolsClient) Close(context.Context, string) error { c.closes++; return nil }
func (c *offlineToolsClient) Tools(context.Context, string) ([]upstream.Tool, error) {
	c.reads++
	return []upstream.Tool{{Name: "lookup", Description: "Synthetic fixture tool"}}, nil
}
func (c *offlineToolsClient) Call(context.Context, string, string, map[string]any) (upstream.CallResult, error) {
	panic("a read-only tools test must not invoke upstream tools")
}
func (c *offlineToolsClient) PID(string) int { return 0 }

func TestDesktopUpstreamToolsAuthenticatedOfflineCatalog(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	client := &offlineToolsClient{}
	manager := upstream.NewManagerWithClient(upstream.NewStore(filepath.Join(root, "upstreams.json")), client)
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	for _, server := range []upstream.Server{
		{ID: "enabled", Name: "Fixture", Transport: "stdio", Command: "never-executed", Enabled: true, Auth: upstream.AuthConfig{Type: "none"}},
		{ID: "disabled", Name: "Disabled", Transport: "stdio", Command: "never-executed", Enabled: false, Auth: upstream.AuthConfig{Type: "none"}},
	} {
		if err := manager.Add(server); err != nil {
			t.Fatal(err)
		}
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindUpstreamOperations(dispatcher, application.NewUpstreamService(manager)); err != nil {
		t.Fatal(err)
	}
	spec, exists := capability.Lookup(capability.UpstreamServerTools)
	contract, visible := spec.Surface(capability.SurfaceDesktop)
	if !exists || !visible || !dispatcher.Bound(capability.UpstreamServerTools) || contract.State == capability.SurfaceExempt || spec.Authorization != capability.AuthorizationOperator || !desktopOperationReadiness(dispatcher, spec, contract).Ready {
		t.Fatal("authenticated Desktop Go tools operation is not ready")
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, credential := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	sequence := 0
	call := func(input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: requestID, Name: string(capability.UpstreamServerTools), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)})}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID || response.TargetID != binding.TargetID || response.RunID != binding.RunID || response.SessionID != binding.SessionID {
			t.Fatalf("unbound response: %+v", response)
		}
		if bytes.Contains(response.Payload, []byte(credential)) {
			t.Fatal("response leaked bootstrap credential")
		}
		return response
	}
	reject := func(input any, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(input)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) > 0 && string(response.Payload) != "null" {
			t.Fatalf("expected %s: %+v", code, response)
		}
	}
	reject(map[string]any{"id": "missing", "refresh": false}, desktopprotocol.ErrorNotFound)
	reject(map[string]any{"id": "disabled", "refresh": false}, desktopprotocol.ErrorInternal)
	reject(map[string]any{"id": "enabled", "refresh": false, "unknown": 1}, desktopprotocol.ErrorInvalidArgument)
	if client.connects != 0 || client.reads != 0 || client.closes != 0 {
		t.Fatal("invalid reads reached synthetic upstream")
	}
	var catalog struct {
		Server       upstream.Server `json:"server"`
		Tools        []upstream.Tool `json:"tools"`
		ProxiedTools []string        `json:"proxied_tools"`
	}
	for index, refresh := range []bool{false, false, true} {
		response := call(map[string]any{"id": "enabled", "refresh": refresh})
		if response.Error != nil || json.Unmarshal(response.Payload, &catalog) != nil {
			t.Fatalf("tools read failed: %+v", response)
		}
		if catalog.Server.ID != "enabled" || len(catalog.Tools) != 1 || catalog.Tools[0].Name != "lookup" || len(catalog.ProxiedTools) != 1 {
			t.Fatalf("invalid catalog: %+v", catalog)
		}
		want := 1
		if index == 2 {
			want = 2
		}
		if client.connects != want || client.reads != want {
			t.Fatalf("cache/refresh boundary: connects=%d reads=%d, want %d", client.connects, client.reads, want)
		}
	}
	if client.closes != 1 {
		t.Fatalf("forced refresh close count %d", client.closes)
	}
	result, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), string(capability.UpstreamServerTools), mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{"id": "enabled"})}))
	if result != nil || application.ErrorCodeOf(err) != application.ErrorUnsupported {
		t.Fatalf("unbound Go owner accepted read: %v, %v", result, err)
	}
	foreign := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: desktopprotocol.RunID("run_ffffffffffffffff"), TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: desktopprotocol.RequestID("req_ffffffffffffffff"), Name: string(capability.UpstreamServerTools), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{"id": "enabled", "refresh": true})})}
	if err := writeWireFrame(control, wireFrame{Envelope: foreign}); err != nil {
		t.Fatal(err)
	}
	if deadline, ok := control.(interface{ SetReadDeadline(time.Time) error }); ok {
		_ = deadline.SetReadDeadline(time.Now().Add(time.Second))
	}
	frame, err := readWireFrame(control)
	if err == nil && frame.Envelope.Error == nil {
		t.Fatalf("foreign run accepted: %+v", frame.Envelope)
	}
	if client.connects != 2 || client.reads != 2 {
		t.Fatal("foreign run reached upstream client")
	}
}
