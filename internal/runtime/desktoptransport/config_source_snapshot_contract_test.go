//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopConfigurationPathAndSnapshotAuthenticatedOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	initialized, err := application.Initialize(application.InitOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if initialized.MCPToken == "" {
		t.Fatal("expected test-only managed credential")
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.ConfigPath, capability.ConfigSnapshotRead} {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s missing authenticated Go read owner: %+v", id, spec)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	unauthorized, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	hello := desktopprotocol.Envelope{Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello, Channel: desktopprotocol.ChannelControl, TargetID: registry.RuntimeBinding().TargetID, Payload: mustJSON(t, testHello(registry.RuntimeBinding().TargetID))}
	if err := writeWireFrame(unauthorized, wireFrame{Auth: "invalid-bootstrap", Envelope: hello}); err != nil {
		t.Fatal(err)
	}
	if socket, ok := unauthorized.(net.Conn); ok {
		_ = socket.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(unauthorized); err == nil {
		t.Fatal("unauthenticated handshake accepted")
	}
	_ = unauthorized.Close()
	if registry.SessionCount() != 0 {
		t.Fatal("unauthenticated connection acquired a session")
	}

	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(10 * time.Second))
	}
	if binding.SessionID == "" || binding.RunID != registry.RuntimeBinding().RunID || binding.TargetID != registry.RuntimeBinding().TargetID {
		t.Fatalf("invalid authenticated binding: %+v", binding)
	}
	for i, operation := range []capability.ID{capability.ConfigPath, capability.ConfigSnapshotRead} {
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", i+1))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: requestID, Name: string(operation), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{})})}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		reply := frame.Envelope
		if reply.Kind != desktopprotocol.KindResponse || reply.RequestID != requestID || reply.RuntimeID != binding.RuntimeID || reply.RunID != binding.RunID || reply.TargetID != binding.TargetID || reply.SessionID != binding.SessionID {
			t.Fatalf("%s lost authenticated response binding: %+v error=%+v", operation, reply, reply.Error)
		}
		if operation == capability.ConfigSnapshotRead && reply.Error != nil && reply.Error.Code == desktopprotocol.ErrorTooLarge {
			if len(reply.Payload) != 0 && string(reply.Payload) != "null" {
				t.Fatalf("oversize denial returned configuration: %s", reply.Payload)
			}
			continue
		}
		if reply.Error != nil {
			t.Fatalf("%s failed: %+v", operation, reply.Error)
		}
		if bytes.Contains(reply.Payload, []byte(initialized.MCPToken)) || bytes.Contains(reply.Payload, []byte("token_hash")) {
			t.Fatalf("%s leaked managed secret material", operation)
		}
		switch operation {
		case capability.ConfigPath:
			var source struct {
				Exists bool   `json:"exists"`
				Format string `json:"format"`
				File   string `json:"file"`
			}
			if err := json.Unmarshal(reply.Payload, &source); err != nil {
				t.Fatal(err)
			}
			if !source.Exists || source.File != filepath.Base(initialized.ConfigPath) || source.Format != string(configformat.JSON) {
				t.Fatalf("safe config source projection absent: %+v", source)
			}
			if bytes.Contains(reply.Payload, []byte(root)) || strings.Contains(source.File, "/") || strings.Contains(source.File, "\\") {
				t.Fatal("config.path revealed a private host source path")
			}
		case capability.ConfigSnapshotRead:
			var rows []struct {
				Key        string `json:"key"`
				Value      string `json:"value"`
				Secret     bool   `json:"secret"`
				Configured bool   `json:"configured"`
			}
			if err := json.Unmarshal(reply.Payload, &rows); err != nil {
				t.Fatal(err)
			}
			if len(rows) == 0 {
				t.Fatal("Go snapshot owner returned no projected settings")
			}
			foundSecret, foundCodeGraph := false, false
			for _, row := range rows {
				if strings.Contains(row.Value, initialized.MCPToken) && initialized.MCPToken != "" {
					t.Fatal("snapshot returned raw credential")
				}
				if row.Key == "transports.http.mcp.auth.token" {
					foundSecret = true
					if !row.Secret || !row.Configured || row.Value == initialized.MCPToken {
						t.Fatalf("unsafe credential presentation: %+v", row)
					}
				}
				if row.Key == "integrations.codegraph.enabled" {
					foundCodeGraph = true
					if row.Secret || row.Value != "true" {
						t.Fatalf("invalid non-sensitive owner projection: %+v", row)
					}
				}
			}
			if !foundSecret || !foundCodeGraph {
				t.Fatalf("incomplete config snapshot: secret=%v codegraph=%v", foundSecret, foundCodeGraph)
			}
		}
	}
	stale := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: "run_aaaaaaaaaaaaaaaa", TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: "req_ffffffffffffffff", Name: string(capability.ConfigSnapshotRead), Payload: mustJSON(t, InvokePayload{})}
	if err := writeWireFrame(control, wireFrame{Envelope: stale}); err != nil {
		t.Fatal(err)
	}
	if _, err := readWireFrame(control); err == nil {
		t.Fatal("stale runtime request reached config snapshot owner")
	}
}
