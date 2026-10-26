//go:build linux

package desktoptransport

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/cftunnel"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type integrationOfflineCFManager struct {
	status cftunnel.Status
	calls  []string
}

func (m *integrationOfflineCFManager) Status() (cftunnel.Status, error) {
	m.calls = append(m.calls, "status")
	return m.status, nil
}
func (m *integrationOfflineCFManager) Probe(context.Context) (cftunnel.ProbeResult, error) {
	m.calls = append(m.calls, "probe")
	return cftunnel.ProbeResult{Status: m.status}, nil
}
func (m *integrationOfflineCFManager) Install(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "install")
	return cftunnel.InstallResult{Status: m.status}, nil
}
func (m *integrationOfflineCFManager) Update(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "update")
	return cftunnel.InstallResult{Status: m.status}, nil
}
func (m *integrationOfflineCFManager) Remove() (cftunnel.RemoveResult, error) {
	m.calls = append(m.calls, "remove")
	return cftunnel.RemoveResult{Status: m.status, Removed: false}, nil
}
func (m *integrationOfflineCFManager) ResolvePath() (string, error) { return "", os.ErrNotExist }

func TestDesktopIntegrationsAuthenticatedOfflineGoOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv("PATH", t.TempDir())
	configState := config.Default()
	configState.Integrations.RTK.Enabled = false
	configState.Integrations.CodeGraph.Enabled = false
	configState.Integrations.TypeSafe.Enabled = true
	configState.Integrations.TypeSafe.Model = "offline-model"
	configState.Integrations.TypeSafe.TimeoutMS = 12000
	setConfig := func(_ context.Context, key, value string) (application.ConfigMutationResult, error) {
		updated := configState
		if err := config.SetValue(&updated, key, value); err != nil {
			return application.ConfigMutationResult{}, err
		}
		configState = updated
		return application.ConfigMutationResult{Config: updated}, nil
	}
	rtkService := &application.RTKService{
		LoadConfig:  func() (config.Config, error) { return configState, nil },
		SetField:    setConfig,
		ManagedRoot: filepath.Join(root, "rtk-assets"),
	}
	codeGraphService := &application.CodeGraphService{
		LoadConfig:  func() (config.Config, error) { return configState, nil },
		ManagedRoot: filepath.Join(root, "codegraph-assets"),
	}
	typesafeService := &application.TypeSafeService{
		LoadConfig: func() (config.Config, error) { return configState, nil },
		Root:       func() string { return filepath.Join(root, "credentials") },
	}
	cfManager := &integrationOfflineCFManager{status: cftunnel.Status{
		Platform: "linux/amd64", Source: cftunnel.SourceUnavailable,
		ManagedSupported: true, Verified: false, ManagedInstalled: false,
	}}
	dispatcher := application.NewDispatcher()
	for _, bind := range []func() error{
		func() error { return application.BindRTKOperations(dispatcher, rtkService) },
		func() error { return application.BindCodeGraphOperations(dispatcher, codeGraphService) },
		func() error { return application.BindTypeSafeOperations(dispatcher, typesafeService) },
		func() error {
			return application.BindCFTunnelOperations(dispatcher, application.NewCFTunnelServiceWithManager(cfManager))
		},
	} {
		if err := bind(); err != nil {
			t.Fatal(err)
		}
	}
	operations := []capability.ID{
		capability.IntegrationRTKStatus, capability.IntegrationRTKEnable, capability.IntegrationRTKDisable,
		capability.IntegrationCodeGraphStatus, capability.IntegrationTypeSafeStatus,
		capability.IntegrationTypeSafeDoctor, capability.IntegrationTypeSafeProbe,
		capability.IntegrationCFStatus, capability.IntegrationCFRemove,
	}
	for _, operation := range operations {
		spec, found := capability.Lookup(operation)
		contract, available := spec.Surface(capability.SurfaceDesktop)
		if !found || !dispatcher.Bound(operation) || !available || contract.State == capability.SurfaceExempt ||
			spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s is not bound to authorized Desktop Go owner", operation)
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
	if connection, ok := control.(net.Conn); ok {
		if err := connection.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	sequence := 0
	call := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest,
			Channel:   desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.RequestID != requestID || response.Envelope.Kind != desktopprotocol.KindResponse ||
			response.Envelope.RunID != binding.RunID || response.Envelope.TargetID != binding.TargetID ||
			response.Envelope.SessionID != binding.SessionID {
			t.Fatalf("%s returned unscoped response: %+v", operation, response.Envelope)
		}
		return response.Envelope
	}
	ok := func(operation capability.ID, input any, confirmed bool, target any) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s failed: %+v", operation, response.Error)
		}
		if err := json.Unmarshal(response.Payload, target); err != nil {
			t.Fatalf("%s invalid response: %v", operation, err)
		}
	}
	reject := func(operation capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) != 0 {
			t.Fatalf("%s expected denial %s, got %+v", operation, code, response)
		}
	}
	var rtkStatus struct {
		Enabled  bool   `json:"enabled"`
		Source   string `json:"source"`
		Verified bool   `json:"verified"`
	}
	ok(capability.IntegrationRTKStatus, map[string]any{}, false, &rtkStatus)
	if rtkStatus.Enabled || rtkStatus.Source != "disabled" || rtkStatus.Verified {
		t.Fatalf("RTK offline status implies readiness: %+v", rtkStatus)
	}
	ok(capability.IntegrationRTKEnable, map[string]any{}, true, &rtkStatus)
	if !rtkStatus.Enabled || rtkStatus.Verified || rtkStatus.Source != "unavailable" || !configState.Integrations.RTK.Enabled {
		t.Fatalf("RTK enabled without executable must remain unavailable: %+v", rtkStatus)
	}
	ok(capability.IntegrationRTKDisable, map[string]any{}, true, &rtkStatus)
	if rtkStatus.Enabled || configState.Integrations.RTK.Enabled {
		t.Fatalf("RTK disable did not return canonical disabled state: %+v", rtkStatus)
	}
	var codegraph struct {
		Enabled    bool `json:"enabled"`
		Resolution struct {
			Source   string `json:"source"`
			Verified bool   `json:"verified"`
		} `json:"resolution"`
	}
	ok(capability.IntegrationCodeGraphStatus, map[string]any{}, false, &codegraph)
	if codegraph.Enabled || codegraph.Resolution.Source != "disabled" || codegraph.Resolution.Verified {
		t.Fatalf("CodeGraph offline status implies readiness: %+v", codegraph)
	}
	var typesafe application.TypeSafeStatus
	ok(capability.IntegrationTypeSafeStatus, map[string]any{}, false, &typesafe)
	if !typesafe.Enabled || typesafe.APIKeyConfigured || typesafe.State != application.TypeSafeMisconfigured {
		t.Fatalf("TypeSafe without credentials is not misconfigured: %+v", typesafe)
	}
	var doctor application.TypeSafeDoctorResult
	ok(capability.IntegrationTypeSafeDoctor, map[string]bool{"probe": false}, false, &doctor)
	if len(doctor.Checks) != 2 || doctor.Probe != nil || doctor.Status.APIKeyConfigured {
		t.Fatalf("local doctor unexpectedly probed external provider: %+v", doctor)
	}
	reject(capability.IntegrationTypeSafeDoctor, map[string]any{"probe": false, "unknown": true}, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.IntegrationTypeSafeProbe, map[string]any{}, false, desktopprotocol.ErrorInternal)
	var cfStatus cftunnel.Status
	ok(capability.IntegrationCFStatus, map[string]any{}, false, &cfStatus)
	if cfStatus.Source != cftunnel.SourceUnavailable || cfStatus.Verified || cfStatus.ManagedInstalled {
		t.Fatalf("Cloudflare offline asset falsely available: %+v", cfStatus)
	}
	for _, action := range []capability.ID{capability.IntegrationCFInstall, capability.IntegrationCFUpdate, capability.IntegrationCFRemove} {
		spec, _ := capability.Lookup(action)
		contract, _ := spec.Surface(capability.SurfaceDesktop)
		if desktopOperationReadiness(dispatcher, spec, contract).Ready {
			t.Fatalf("obsolete Cloudflare asset action %s advertised Desktop readiness", action)
		}
		reject(action, map[string]any{}, false, desktopprotocol.ErrorUnsupported)
		reject(action, map[string]any{}, true, desktopprotocol.ErrorUnsupported)
	}
	for _, operation := range operations {
		if _, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), string(operation), mustJSON(t, InvokePayload{Confirmed: true})); application.ErrorCodeOf(err) != application.ErrorUnsupported {
			t.Fatalf("unbound %s unexpectedly accepted: %v", operation, err)
		}
	}
}
