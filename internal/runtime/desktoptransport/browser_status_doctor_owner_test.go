//go:build linux

package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopBrowserStatusDoctorGoOwnerOffline(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if _, err := application.Initialize(application.InitOptions{}); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	var detection, verification int
	service := &application.BrowserIntegrationService{
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Root:       func() string { return root },
		Detect: func(_ context.Context, opts browser.Options) browser.Capability {
			detection++
			if !opts.Passive || opts.StateRoot != root {
				t.Errorf("browser detection escaped passive isolated root: %+v", opts)
			}
			return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "fixture browser absent"}
		},
		Verify: func(context.Context, browser.Capability) browser.ProbeResult {
			verification++
			return browser.ProbeResult{Usable: true}
		},
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindBrowserIntegrationOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.IntegrationBrowserStatus, capability.IntegrationBrowserDoctor} {
		spec, found := capability.Lookup(id)
		if !found || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || !spec.Effects.ReadOnly {
			t.Fatalf("missing authenticated read-only Go owner for %s: %+v", id, spec)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	call := func(id capability.ID, sequence int) []byte {
		t.Helper()
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{})}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID || response.Error != nil ||
			response.RuntimeID != binding.RuntimeID || response.RunID != binding.RunID ||
			response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("unbound browser owner response: %+v", response)
		}
		if bytes.Contains(response.Payload, []byte(root)) {
			t.Fatal("browser status unexpectedly exposed the private profile root")
		}
		return response.Payload
	}
	statusPayload := call(capability.IntegrationBrowserStatus, 1)
	var status application.BrowserIntegrationStatus
	if err := json.Unmarshal(statusPayload, &status); err != nil {
		t.Fatal(err)
	}
	if status.State != application.BrowserIntegrationUnavailable || status.Running || !status.Enabled || detection != 1 || verification != 0 {
		t.Fatalf("status not passive: status=%+v detect=%d verify=%d", status, detection, verification)
	}
	doctorPayload := call(capability.IntegrationBrowserDoctor, 2)
	var doctor application.BrowserDoctorResult
	if err := json.Unmarshal(doctorPayload, &doctor); err != nil {
		t.Fatal(err)
	}
	if doctor.Status.State != application.BrowserIntegrationUnavailable || len(doctor.Checks) == 0 || detection != 2 || verification != 0 {
		t.Fatalf("offline doctor triggered an active browser probe: doctor=%+v detect=%d verify=%d", doctor, detection, verification)
	}
	for _, check := range doctor.Checks {
		if check.ID == "usable" && check.OK {
			t.Fatal("offline browser reported usable without a browser")
		}
	}
}
