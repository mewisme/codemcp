package desktoptransport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
	"unicode/utf16"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	managed "go.mewis.me/codemcp/internal/service"
)

func targetFixture(t *testing.T) (RuntimeTarget, runtimecontrol.RuntimeStatus, Discovery) {
	t.Helper()
	id, err := TargetIDForLocation(TargetWSL, "linux", "Ubuntu", "/home/test/.cm")
	if err != nil {
		t.Fatal(err)
	}
	target := RuntimeTarget{ID: id, Kind: TargetWSL, Platform: "linux", Distribution: "Ubuntu", ConfigRoot: "/home/test/.cm", ConfigRootID: string(id), RuntimeID: "inst_0123456789abcdef0123456789abcdef", Configured: true, Services: []TargetService{{Scope: managed.ScopeUser, ID: "test-service", Installed: true}}}
	status := runtimecontrol.RuntimeStatus{PID: 42, RunID: "run_0123456789abcdef", Lifecycle: "ready", Managed: true, ServiceID: "test-service", ServiceScope: "user", ConfigRoot: target.ConfigRoot}
	discovery := Discovery{Version: DiscoveryVersion, Generation: "test", PID: 42, Protocol: desktopprotocol.Version, RuntimeID: target.RuntimeID, RunID: desktopprotocol.RunID(status.RunID), TargetID: id, Ready: true,
		RuntimeVersion: "0.3.3", Endpoints: []Endpoint{{Kind: EndpointWSLTCP, Address: "127.0.0.1:43210", Ready: true, Channels: []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream}}}, UpdatedAt: time.Now()}
	return target, status, discovery
}

func TestTargetLocationIdentitySeparatesHostsAndDistributions(t *testing.T) {
	tests := []struct {
		kind                   TargetKind
		platform, distro, root string
	}{
		{TargetNativeWindows, "windows", "", "C:\\Users\\mew\\.cm"},
		{TargetNativeUnix, "linux", "", "/home/mew/.cm"},
		{TargetWSL, "linux", "Ubuntu", "/home/mew/.cm"},
		{TargetWSL, "linux", "Debian", "/home/mew/.cm"},
		{TargetWSL, "linux", "Ubuntu", "/home/mew/.cm-other"},
	}
	seen := map[desktopprotocol.TargetID]bool{}
	for _, test := range tests {
		id, err := TargetIDForLocation(test.kind, test.platform, test.distro, test.root)
		if err != nil || id.Validate() != nil || seen[id] {
			t.Fatalf("identity collision or invalid: %v %v", id, err)
		}
		seen[id] = true
		repeat, _ := TargetIDForLocation(test.kind, test.platform, test.distro, test.root)
		if repeat != id {
			t.Fatal("identity unstable")
		}
	}
	a, _ := TargetIDForLocation(TargetNativeWindows, "windows", "", "C:/Users/Mew/.cm")
	b, _ := TargetIDForLocation(TargetNativeWindows, "windows", "", "c:\\users\\mew\\.cm")
	if a != b {
		t.Fatal("Windows case/separator identity mismatch")
	}
	if _, err := TargetIDForLocation(TargetWSL, "windows", "Ubuntu", "C:/"); err == nil {
		t.Fatal("invalid WSL platform accepted")
	}
}

func TestTargetReadinessAndOwnership(t *testing.T) {
	cases := []struct {
		name     string
		edit     func(*RuntimeTarget, *runtimecontrol.RuntimeStatus, *Discovery)
		running  bool
		state    TargetState
		conflict bool
	}{
		{"ready", nil, true, TargetReady, false},
		{"stopped", nil, false, TargetStopped, false},
		{"starting", func(_ *RuntimeTarget, s *runtimecontrol.RuntimeStatus, _ *Discovery) { s.Starting = true }, true, TargetStarting, false},
		{"upgrading", func(_ *RuntimeTarget, s *runtimecontrol.RuntimeStatus, _ *Discovery) { s.Lifecycle = "upgrading" }, true, TargetUpgrading, false},
		{"incompatible", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) { d.Protocol++ }, true, TargetIncompatible, false},
		{"stale-run", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) {
			d.RunID = "run_1111111111111111"
		}, true, TargetUnavailable, false},
		{"stale-target", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) {
			d.TargetID = "target_1111111111111111"
		}, true, TargetUnavailable, false},
		{"stale-pid", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) { d.PID++ }, true, TargetUnavailable, false},
		{"unmanaged", func(_ *RuntimeTarget, s *runtimecontrol.RuntimeStatus, _ *Discovery) { s.Managed = false }, true, TargetReady, true},
		{"wrong-service", func(_ *RuntimeTarget, s *runtimecontrol.RuntimeStatus, _ *Discovery) { s.ServiceID = "other" }, true, TargetReady, true},
		{"wrong-config", func(_ *RuntimeTarget, s *runtimecontrol.RuntimeStatus, _ *Discovery) { s.ConfigRoot = "/other" }, true, TargetReady, true},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			target, status, discovery := targetFixture(t)
			if test.edit != nil {
				test.edit(&target, &status, &discovery)
			}
			projectTargetReadiness(&target, status, test.running, nil, &discovery)
			if target.State != test.state || target.OwnershipConflict != test.conflict {
				t.Fatalf("%+v", target)
			}
			if test.conflict && len(target.Lifecycle) != 0 {
				t.Fatal("conflicting owner advertised lifecycle mutations")
			}
			if !test.conflict && len(target.Lifecycle) != 3 {
				t.Fatal("canonical lifecycle missing")
			}
			if test.state != TargetReady && len(target.Endpoints) != 0 {
				t.Fatal("unready endpoints exposed")
			}
		})
	}
	target, status, _ := targetFixture(t)
	projectTargetReadiness(&target, status, true, nil, nil)
	if target.State != TargetIncompatible {
		t.Fatal("missing protocol accepted")
	}
	target, status, discovery := targetFixture(t)
	projectTargetReadiness(&target, status, false, errors.New("secret diagnostic"), &discovery)
	data, _ := json.Marshal(target)
	if target.State != TargetUnavailable || string(data) == "" {
		t.Fatal("probe failure not represented")
	}
}

func TestTargetReadinessReportsExactDiscoveryMismatch(t *testing.T) {
	cases := []struct {
		name string
		edit func(*RuntimeTarget, *runtimecontrol.RuntimeStatus, *Discovery)
		code string
	}{
		{"target", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) {
			d.TargetID = "target_1111111111111111"
		}, "endpoint_target_mismatch"},
		{"run", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) {
			d.RunID = "run_1111111111111111"
		}, "endpoint_run_mismatch"},
		{"pid", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) { d.PID++ }, "endpoint_pid_mismatch"},
		{"runtime", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) {
			d.RuntimeID = "inst_11111111111111111111111111111111"
		}, "endpoint_runtime_mismatch"},
		{"invalid", func(_ *RuntimeTarget, _ *runtimecontrol.RuntimeStatus, d *Discovery) { d.Ready = false }, "invalid_endpoint_discovery"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target, status, discovery := targetFixture(t)
			tc.edit(&target, &status, &discovery)
			projectTargetReadiness(&target, status, true, nil, &discovery)
			if target.State != TargetUnavailable || len(target.Diagnostics) != 1 || target.Diagnostics[0].Code != tc.code {
				t.Fatalf("unexpected readiness: %+v", target)
			}
			if len(target.Endpoints) != 0 {
				t.Fatal("mismatched discovery exposed endpoints")
			}
		})
	}
}

func TestTargetSwitchClearsWorkspaceAndRequiresNewSession(t *testing.T) {
	target, status, discovery := targetFixture(t)
	projectTargetReadiness(&target, status, true, nil, &discovery)
	expected := TargetPrepareInput{TargetID: target.ID, RunID: target.RunID}
	prep, err := PrepareTargetSwitch(target, expected)
	if err != nil {
		t.Fatal(err)
	}
	if !prep.ClearWorkspaceSelection || !prep.FreshBootstrapRequired || !prep.RuntimeSurvivesDetach || !prep.ClosePreviousSession || !prep.DiscardPreviousCredentials {
		t.Fatalf("%+v", prep)
	}
	binding := desktopprotocol.SessionBinding{Version: desktopprotocol.Version, RuntimeID: target.RuntimeID, RunID: target.RunID, TargetID: target.ID, SessionID: "dsk_1111111111111111"}
	if err := ValidateTargetAttachment(target, binding); err != nil {
		t.Fatal(err)
	}
	binding.RunID = "run_2222222222222222"
	if !desktopprotocol.IsErrorCode(ValidateTargetAttachment(target, binding), desktopprotocol.ErrorStaleSession) {
		t.Fatal("stale attachment accepted")
	}
	expected.RunID = binding.RunID
	if _, err := PrepareTargetSwitch(target, expected); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatal("stale preparation accepted")
	}
	target.State = TargetUpgrading
	if _, err := PrepareTargetSwitch(target, TargetPrepareInput{TargetID: target.ID, RunID: target.RunID}); err == nil {
		t.Fatal("upgrading target accepted")
	}
}

func TestTargetLifecycleDispatchAndConflictEnforcement(t *testing.T) {
	target, _, _ := targetFixture(t)
	target.Lifecycle = []capability.ID{capability.RuntimeUp, capability.RuntimeDown, capability.RuntimeRestart}
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.RuntimeUp: true, capability.RuntimeDown: true, capability.RuntimeRestart: true}}
	for _, action := range []string{"up", "down", "restart"} {
		if _, err := InvokeTargetLifecycle(t.Context(), dispatcher, target, target.ID, action, managed.ScopeUser, true); err != nil {
			t.Fatal(err)
		}
	}
	if dispatcher.callCount() != 3 {
		t.Fatal("lifecycle bypassed dispatcher")
	}
	for _, iface := range dispatcher.ifaces {
		if iface != application.OperationInterfaceDesktop {
			t.Fatal("wrong operation surface")
		}
	}
	target.OwnershipConflict = true
	if _, err := InvokeTargetLifecycle(t.Context(), dispatcher, target, target.ID, "down", managed.ScopeUser, true); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatal("owner conflict bypass")
	}
	target.OwnershipConflict = false
	if _, err := InvokeTargetLifecycle(t.Context(), dispatcher, target, "target_1111111111111111", "restart", managed.ScopeUser, true); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatal("wrong target accepted")
	}
	spec, _ := capability.Lookup(capability.RuntimeDown)
	_, err := InvokeTargetLifecycle(t.Context(), dispatcher, target, target.ID, "down", managed.ScopeUser, false)
	if requiresDesktopConfirmation(spec) {
		if err == nil || dispatcher.callCount() != 3 {
			t.Fatal("canonical confirmation bypass")
		}
	} else if err != nil || dispatcher.callCount() != 4 {
		t.Fatal("adapter added confirmation beyond canonical policy")
	}
}

func TestTargetControlRequestsRejectWorkspaceInputsAndStaleBinding(t *testing.T) {
	target, status, discovery := targetFixture(t)
	projectTargetReadiness(&target, status, true, nil, &discovery)
	server := &Server{targetInspector: func(context.Context) (RuntimeTarget, error) { return target, nil }}
	binding := desktopprotocol.SessionBinding{Version: 1, TargetID: target.ID, RuntimeID: target.RuntimeID, RunID: target.RunID, SessionID: "dsk_1111111111111111"}
	request := desktopprotocol.Envelope{Name: TargetInspectRequest, Payload: json.RawMessage("{}")}
	if _, err := server.handleTargetRequest(t.Context(), binding, request); err != nil {
		t.Fatal(err)
	}
	request.Payload = json.RawMessage(`{"workspace_id":"ws_test"}`)
	if _, err := server.handleTargetRequest(t.Context(), binding, request); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatal("workspace identity silently reinterpreted")
	}
	request.Name = TargetPrepareRequest
	request.Payload, _ = json.Marshal(TargetPrepareInput{TargetID: target.ID, RunID: target.RunID})
	if _, err := server.handleTargetRequest(t.Context(), binding, request); err != nil {
		t.Fatal(err)
	}
	binding.TargetID = "target_1111111111111111"
	if _, err := server.handleTargetRequest(t.Context(), binding, request); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatal("cross-target request accepted")
	}
}

func TestInspectMissingTargetDoesNotCreateState(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	target, err := InspectLocalTarget(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if target.State != TargetMissing || target.Configured || target.Running || len(target.Lifecycle) != 0 {
		t.Fatalf("%+v", target)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("inspection created runtime state")
	}
	id, err := LocalTargetID(root)
	if err != nil || target.ID != id || target.ConfigRoot != config.RootPath() {
		t.Fatal("missing target identity mismatch")
	}
	if _, err := os.Stat(filepath.Join(root, "state", "instance.json")); !os.IsNotExist(err) {
		t.Fatal("instance created")
	}
}

func TestWSLDiscoveryUTF16AndExactArgv(t *testing.T) {
	units := utf16.Encode([]rune("Ubuntu\r\nDebian\r\nUbuntu\r\n"))
	data := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(data[i*2:], u)
	}
	values, err := DiscoverWSLDistributions(t.Context(), func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program != "wsl.exe" || !reflect.DeepEqual(args, []string{"--list", "--quiet"}) {
			t.Fatalf("unexpected argv: %s %v", program, args)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded discovery")
		}
		return data, nil
	})
	if err != nil || len(values) != 2 || values[0].Name != "Debian" || values[1].Name != "Ubuntu" {
		t.Fatalf("%v %v", values, err)
	}
	for _, bad := range []string{"--exec", "Ubuntu\nwhoami", string(make([]byte, 65537))} {
		_, err := DiscoverWSLDistributions(t.Context(), func(context.Context, string, ...string) ([]byte, error) { return []byte(bad), nil })
		if bad != "Ubuntu\nwhoami" && err == nil {
			t.Fatal("invalid discovery accepted")
		}
	}
}

func TestWSLProbeUsesStructuredOutputAndValidatesIdentity(t *testing.T) {
	target, _, _ := targetFixture(t)
	target.State = TargetStopped
	data, _ := json.Marshal(target)
	result, err := ProbeWSLTarget(t.Context(), "Ubuntu", "/home/test/bin/cm", func(_ context.Context, program string, args ...string) ([]byte, error) {
		want := []string{"--distribution", "Ubuntu", "--exec", "/home/test/bin/cm", "_desktop", "inspect"}
		if program != "wsl.exe" || !reflect.DeepEqual(args, want) {
			t.Fatalf("%s %v", program, args)
		}
		return data, nil
	})
	if err != nil || result.Target == nil || result.State != TargetStopped {
		t.Fatalf("%+v %v", result, err)
	}
	if _, err := ProbeWSLTarget(t.Context(), "Debian", "cm", func(context.Context, string, ...string) ([]byte, error) { return data, nil }); err == nil {
		t.Fatal("cross-distribution identity accepted")
	}
	result, err = ProbeWSLTarget(t.Context(), "Ubuntu", "cm", func(context.Context, string, ...string) ([]byte, error) { return []byte("human CLI status"), nil })
	if err != nil || result.State != TargetIncompatible {
		t.Fatal("human CLI output parsed as target")
	}
}
