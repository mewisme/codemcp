//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopConfigListAuthenticatedSetupCatalogRedactsSecrets(t *testing.T) {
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
		t.Fatal("auth fixture did not create a Go-managed credential")
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	spec, ok := capability.Lookup(capability.ConfigList)
	if !ok || !dispatcher.Bound(capability.ConfigList) ||
		spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
		t.Fatal("Desktop configuration inventory lacks canonical Go owner authorization")
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	sequence := 0
	call := func(input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		envelope := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(capability.ConfigList),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: envelope}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID ||
			response.RuntimeID != binding.RuntimeID || response.RunID != binding.RunID ||
			response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("unbound config list response: %+v", response)
		}
		if bytes.Contains(response.Payload, []byte(initialized.MCPToken)) {
			t.Fatal("Desktop setup inventory leaked Go-authored credential")
		}
		return response
	}
	var all []application.SettingResult
	for offset := 0; offset < 4096; offset += 8 {
		response := call(application.ConfigListInput{IncludeCatalog: true, Offset: offset, Limit: 8})
		if response.Error != nil {
			t.Fatalf("Go paginated config list denied at offset %d: %+v", offset, response.Error)
		}
		var page []application.SettingResult
		if err := json.Unmarshal(response.Payload, &page); err != nil {
			t.Fatal(err)
		}
		if len(page) > 8 {
			t.Fatalf("Go owner returned oversized config page: %d", len(page))
		}
		all = append(all, page...)
		if len(page) < 8 {
			break
		}
	}
	if len(all) == 0 {
		t.Fatal("Go owner returned empty desktop setup catalog")
	}
	foundSecret, foundCodeGraph := false, false
	for _, row := range all {
		if row.Spec.Key == "transports.http.mcp.auth.token" {
			foundSecret = true
			if !row.Spec.Secret || row.Configured == nil || !*row.Configured || row.Value == initialized.MCPToken {
				t.Fatalf("Go inventory leaked credential: %+v", row.Spec)
			}
		}
		if row.Spec.Key == "integrations.codegraph.enabled" {
			foundCodeGraph = true
			if row.Value != "true" || row.Spec.Secret {
				t.Fatalf("Go inventory omitted the canonical CodeGraph boolean: %+v", row)
			}
		}
	}
	if !foundSecret || !foundCodeGraph {
		t.Fatalf("Desktop setup catalog missing credential configured metadata or CodeGraph setting: secret=%t codegraph=%t", foundSecret, foundCodeGraph)
	}
	var filtered []application.SettingResult
	if response := call(application.ConfigListInput{Prefix: "integrations.codegraph", Query: "enabled", IncludeCatalog: true, Limit: 8}); response.Error != nil {
		t.Fatalf("Go filtered config list denied: %+v", response.Error)
	} else if err := json.Unmarshal(response.Payload, &filtered); err != nil {
		t.Fatal(err)
	}
	if len(filtered) != 1 || filtered[0].Spec.Key != "integrations.codegraph.enabled" {
		t.Fatalf("Go ignored typed prefix/query scope: %+v", filtered)
	}
	if response := call(application.ConfigListInput{Prefix: "no.such.config.", Limit: 8}); response.Error != nil {
		t.Fatalf("unknown inventory prefix must return empty list: %+v", response.Error)
	} else if string(response.Payload) != "[]" {
		t.Fatalf("unknown prefix exposed settings: %s", response.Payload)
	}
	for _, invalid := range []application.ConfigListInput{{IncludeCatalog: true}, {Offset: -1, Limit: 8}, {Offset: 0, Limit: 9}} {
		response := call(invalid)
		if response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument {
			t.Fatalf("Desktop accepted an unbounded or invalid inventory query: %+v", response)
		}
	}
}
