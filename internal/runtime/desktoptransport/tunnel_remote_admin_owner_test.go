package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
)

const (
	tunnelOwnerAdminKey   = "tunnel-owner-admin-private-value"
	tunnelOwnerRuntimeKey = "tunnel-owner-runtime-private-value"
	tunnelOwnerGenerated  = "sk-tunnel-owner-generated-value"
)

// tunnelControlPlane is an external-I/O fixture for the OpenAI tunnel control
// plane. The real Go owners and config store run unmodified against it.
type tunnelControlPlane struct {
	mu          sync.Mutex
	server      *httptest.Server
	requests    []string
	manageDeny  bool
	emptyList   bool
	tunnels     map[string]string
	bearerByReq []string
}

func newTunnelControlPlane(t *testing.T) *tunnelControlPlane {
	t.Helper()
	plane := &tunnelControlPlane{tunnels: map[string]string{"tunnel_one": "One"}}
	plane.server = httptest.NewServer(http.HandlerFunc(plane.serve))
	t.Cleanup(plane.server.Close)
	return plane
}

func (plane *tunnelControlPlane) serve(w http.ResponseWriter, r *http.Request) {
	plane.mu.Lock()
	defer plane.mu.Unlock()
	plane.requests = append(plane.requests, r.Method+" "+r.URL.Path)
	plane.bearerByReq = append(plane.bearerByReq, r.Header.Get("Authorization"))
	body := func(id, name string) string {
		return `{"id":"` + id + `","name":"` + name + `","description":"fixture","workspace_ids":["ws_admin"]}`
	}
	segments := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/v1/tunnels":
		if plane.manageDeny {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if plane.emptyList {
			_, _ = w.Write([]byte(`{"tunnels":[]}`))
			return
		}
		items := make([]string, 0, len(plane.tunnels))
		for id, name := range plane.tunnels {
			items = append(items, body(id, name))
		}
		_, _ = w.Write([]byte(`{"tunnels":[` + strings.Join(items, ",") + `]}`))
	case r.Method == http.MethodPost && r.URL.Path == "/v1/tunnels":
		if plane.manageDeny {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		plane.tunnels["tunnel_created"] = "Created"
		_, _ = w.Write([]byte(body("tunnel_created", "Created")))
	case len(segments) == 3 && segments[0] == "v1" && segments[1] == "tunnels":
		id := segments[2]
		name, found := plane.tunnels[id]
		switch {
		case !found:
			http.Error(w, "not found", http.StatusNotFound)
		case r.Method == http.MethodGet:
			_, _ = w.Write([]byte(body(id, name)))
		case plane.manageDeny:
			http.Error(w, "forbidden", http.StatusForbidden)
		case r.Method == http.MethodPost:
			plane.tunnels[id] = "Renamed"
			_, _ = w.Write([]byte(body(id, "Renamed")))
		case r.Method == http.MethodDelete:
			delete(plane.tunnels, id)
			_, _ = w.Write([]byte(body(id, name)))
		default:
			http.Error(w, "unsupported", http.StatusMethodNotAllowed)
		}
	case r.Method == http.MethodGet && r.URL.Path == "/v1/organization/projects":
		_, _ = w.Write([]byte(`{"data":[{"id":"proj_default","name":"Default project","status":"active"}]}`))
	case r.Method == http.MethodGet && r.URL.Path == "/v1/organization/projects/proj_default/service_accounts":
		_, _ = w.Write([]byte(`{"data":[{"id":"svc_runtime","name":"codemcp tunnel runtime"}]}`))
	case r.Method == http.MethodPost && r.URL.Path == "/v1/organization/projects/proj_default/service_accounts/svc_runtime/api_keys":
		_, _ = w.Write([]byte(`{"id":"key_runtime","value":"` + tunnelOwnerGenerated + `"}`))
	default:
		http.NotFound(w, r)
	}
}

func (plane *tunnelControlPlane) count() int {
	plane.mu.Lock()
	defer plane.mu.Unlock()
	return len(plane.requests)
}

func (plane *tunnelControlPlane) sawMethodPath(entry string) bool {
	plane.mu.Lock()
	defer plane.mu.Unlock()
	for _, request := range plane.requests {
		if request == entry {
			return true
		}
	}
	return false
}

func tunnelOwnerRoot(t *testing.T, controlPlaneURL string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	cfg.Tunnel.ControlPlaneBaseURL = controlPlaneURL
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopTunnelManagementThroughGoOwnerWithRemoteControlPlane(t *testing.T) {
	plane := newTunnelControlPlane(t)
	tunnelOwnerRoot(t, plane.server.URL)
	dispatcher := application.NewDispatcher()
	if err := application.BindTunnelOperations(dispatcher); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	secrets := []string{tunnelOwnerAdminKey, tunnelOwnerRuntimeKey, tunnelOwnerGenerated}
	marshal := func(value any) json.RawMessage {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	checkNoSecret := func(label string, body []byte, err error) {
		t.Helper()
		for _, secret := range secrets {
			if bytes.Contains(body, []byte(secret)) || (err != nil && strings.Contains(err.Error(), secret)) {
				t.Fatalf("%s disclosed a tunnel credential", label)
			}
		}
	}
	call := func(id capability.ID, input any, confirmed bool) ([]byte, error) {
		t.Helper()
		value, err := dispatchDesktopOperation(ctx, dispatcher, string(id), marshal(InvokePayload{Input: marshal(input), Confirmed: confirmed}))
		var body []byte
		if err == nil {
			body = marshal(value)
		}
		checkNoSecret(string(id), body, err)
		return body, err
	}
	protected := func(kind, credential string, confirmed bool) ([]byte, error) {
		t.Helper()
		value, err := dispatchDesktopTunnelCredentialSet(ctx, dispatcher, marshal(InvokePayload{
			Input: marshal(map[string]any{"kind": kind, "credential": credential}), Confirmed: confirmed,
		}))
		var body []byte
		if err == nil {
			body = marshal(value)
		}
		checkNoSecret("protected "+kind, body, err)
		return body, err
	}
	mustCode := func(label string, err error, code application.ErrorCode) {
		t.Helper()
		if err == nil || application.ErrorCodeOf(err) != code {
			t.Fatalf("%s expected %s, got %v", label, code, err)
		}
	}
	mustFail := func(label string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s unexpectedly succeeded", label)
		}
	}
	mustOK := func(label string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s failed: %v", label, err)
		}
	}
	for _, id := range []capability.ID{
		capability.TunnelAdminKeyRemove, capability.TunnelAdminKeySet, capability.TunnelAdminKeyStatus, capability.TunnelAdminKeyVerify,
		capability.TunnelConfigRead, capability.TunnelConfigure, capability.TunnelCreate, capability.TunnelDelete, capability.TunnelDisable,
		capability.TunnelEnable, capability.TunnelGet, capability.TunnelList, capability.TunnelStatus, capability.TunnelSync,
		capability.TunnelUpdate, capability.TunnelUse,
	} {
		spec, found := capability.Lookup(id)
		contract, surface := spec.Surface(capability.SurfaceDesktop)
		if !found || !surface || contract.State == capability.SurfaceExempt || !dispatcher.Bound(id) {
			t.Fatalf("%s is not bound to the Go owner for Desktop", id)
		}
	}

	// Unconfigured/pending: every remote operation is denied by the Go owner
	// before any control-plane request is made.
	for _, view := range []capability.ID{capability.TunnelStatus, capability.TunnelConfigRead} {
		body, err := call(view, map[string]any{}, false)
		mustOK(string(view), err)
		var snapshot application.TunnelView
		mustOK("decode "+string(view), json.Unmarshal(body, &snapshot))
		if snapshot.Connected || snapshot.Configured || snapshot.RuntimeKeyConfigured || snapshot.Admin.KeyConfigured || snapshot.Admin.Verified {
			t.Fatalf("%s fabricated tunnel readiness: %+v", view, snapshot)
		}
	}
	for _, denied := range []struct {
		id    capability.ID
		input any
	}{
		{capability.TunnelList, map[string]any{}},
		{capability.TunnelGet, map[string]any{"id": "tunnel_one"}},
		{capability.TunnelCreate, map[string]any{"request": map[string]any{"Name": "x"}}},
		{capability.TunnelUpdate, map[string]any{"id": "tunnel_one", "request": map[string]any{"Name": "x"}}},
		{capability.TunnelDelete, map[string]any{"id": "tunnel_one"}},
		{capability.TunnelUse, map[string]any{"id": "tunnel_one", "auto_generate_runtime_key": true}},
		{capability.TunnelAdminKeyVerify, map[string]any{}},
		{capability.TunnelSync, map[string]any{}},
	} {
		_, err := call(denied.id, denied.input, true)
		mustFail("unconfigured "+string(denied.id), err)
	}
	if plane.count() != 0 {
		t.Fatalf("unconfigured owner reached the control plane: %v", plane.requests)
	}

	// Credentials: generic JSON never carries or sets a key.
	_, err := call(capability.TunnelAdminKeySet, map[string]any{"Key": tunnelOwnerAdminKey}, true)
	mustCode("generic admin key set", err, application.ErrorUnsupported)
	for _, input := range []any{
		map[string]any{"Runtime": map[string]any{"api_key": tunnelOwnerRuntimeKey}},
		map[string]any{"Runtime": map[string]any{"APIKey": tunnelOwnerRuntimeKey}},
	} {
		_, err = call(capability.TunnelConfigure, input, true)
		mustCode("generic runtime key via tunnel.configure", err, application.ErrorInvalidArgument)
	}
	_, err = call(capability.TunnelUse, map[string]any{"id": "tunnel_one", "runtime_api_key": tunnelOwnerRuntimeKey}, true)
	mustCode("generic runtime key via tunnel.use", err, application.ErrorInvalidArgument)
	if loaded, loadErr := config.Load(); loadErr != nil || loaded.Tunnel.APIKey != "" || loaded.Tunnel.Admin.Key != "" {
		t.Fatalf("generic credential attempt reached the store: %v", loadErr)
	}
	spec, _ := capability.Lookup(capability.TunnelAdminKeySet)
	contract, _ := spec.Surface(capability.SurfaceDesktop)
	if readiness := desktopOperationReadiness(dispatcher, spec, contract); readiness.Ready || readiness.UnavailableReason == "" {
		t.Fatalf("generic admin key entry advertised as ready: %+v", readiness)
	}
	_, err = protected("admin", tunnelOwnerAdminKey, false)
	mustCode("unconfirmed protected key", err, application.ErrorInvalidArgument)
	_, err = protected("admin", "   ", true)
	mustCode("blank protected key", err, application.ErrorInvalidArgument)
	_, err = protected("admin", strings.Repeat("x", desktopTunnelCredentialLimit+1), true)
	mustCode("oversized protected key", err, application.ErrorInvalidArgument)
	_, err = protected("other", tunnelOwnerAdminKey, true)
	mustCode("unknown protected key kind", err, application.ErrorInvalidArgument)
	_, err = dispatchDesktopTunnelCredentialSet(ctx, dispatcher, marshal(InvokePayload{
		Input: marshal(map[string]any{"kind": "admin", "credential": tunnelOwnerAdminKey, "extra": true}), Confirmed: true,
	}))
	mustCode("protected key with extra field", err, application.ErrorInvalidArgument)
	_, err = dispatchDesktopTunnelCredentialSet(ctx, application.NewDispatcher(), marshal(InvokePayload{
		Input: marshal(map[string]any{"kind": "admin", "credential": tunnelOwnerAdminKey}), Confirmed: true,
	}))
	mustCode("protected key without bound owner", err, application.ErrorUnsupported)

	body, err := protected("admin", tunnelOwnerAdminKey, true)
	mustOK("protected admin key", err)
	var adminStatus application.TunnelAdminStatus
	mustOK("decode admin status", json.Unmarshal(body, &adminStatus))
	if !adminStatus.KeyConfigured || adminStatus.Verified || adminStatus.Access.Read || adminStatus.Access.Manage {
		t.Fatalf("stored admin key fabricated verified access: %+v", adminStatus)
	}
	if loaded, loadErr := config.Load(); loadErr != nil || loaded.Tunnel.Admin.Key != tunnelOwnerAdminKey {
		t.Fatalf("protected admin key was not persisted: %v", loadErr)
	}
	body, err = protected("runtime", tunnelOwnerRuntimeKey, true)
	mustOK("protected runtime key", err)
	var view application.TunnelView
	mustOK("decode runtime view", json.Unmarshal(body, &view))
	if !view.RuntimeKeyConfigured || view.RuntimeKeyPreview == tunnelOwnerRuntimeKey {
		t.Fatalf("runtime key response is not masked: %+v", view)
	}
	if loaded, loadErr := config.Load(); loadErr != nil || loaded.Tunnel.APIKey != tunnelOwnerRuntimeKey {
		t.Fatalf("protected runtime key was not persisted: %v", loadErr)
	}

	// Invalid scope and pending verification: stored keys alone grant nothing.
	_, err = call(capability.TunnelConfigure, map[string]any{"AdminScope": map[string]any{
		"organization_id": "org_a", "workspace_id": "ws_a",
	}}, true)
	mustFail("ambiguous admin scope", err)
	_, err = call(capability.TunnelConfigure, map[string]any{"AdminEnabled": true, "AdminScope": map[string]any{"workspace_id": "ws_admin"}}, true)
	mustOK("admin scope", err)
	for _, denied := range []capability.ID{capability.TunnelList, capability.TunnelCreate} {
		input := any(map[string]any{})
		if denied == capability.TunnelCreate {
			input = map[string]any{"request": map[string]any{"Name": "x"}}
		}
		_, err = call(denied, input, true)
		mustFail("unverified "+string(denied), err)
	}
	if plane.count() != 0 {
		t.Fatalf("unverified admin key reached the control plane: %v", plane.requests)
	}

	// Verification is explicit, confirmed, and records real Manage access.
	_, err = call(capability.TunnelAdminKeyVerify, map[string]any{}, false)
	mustCode("unconfirmed verify", err, application.ErrorInvalidArgument)
	if plane.count() != 0 {
		t.Fatal("unconfirmed verify reached the control plane")
	}
	body, err = call(capability.TunnelAdminKeyVerify, map[string]any{}, true)
	mustOK("verify", err)
	var verified application.TunnelVerifyResult
	mustOK("decode verify", json.Unmarshal(body, &verified))
	if verified.Count != 1 || !verified.Status.Verified || !verified.Status.Access.Manage || verified.Scope.WorkspaceID != "ws_admin" {
		t.Fatalf("verify result: %+v", verified)
	}
	if plane.bearerByReq[len(plane.bearerByReq)-1] != "Bearer "+tunnelOwnerAdminKey {
		t.Fatal("verification did not use the stored admin key")
	}

	// Remote reads: list is explicit, empty list is a real empty result.
	body, err = call(capability.TunnelList, map[string]any{}, false)
	mustOK("list", err)
	var listed []struct{ ID, Name string }
	mustOK("decode list", json.Unmarshal(body, &listed))
	if len(listed) != 1 || listed[0].ID != "tunnel_one" {
		t.Fatalf("list: %s", body)
	}
	if metadata, loadErr := config.LoadTunnelMetadata("tunnel_one"); loadErr != nil || metadata.Name != "One" {
		t.Fatalf("list did not persist owner metadata: %v", loadErr)
	}
	plane.mu.Lock()
	plane.emptyList = true
	plane.mu.Unlock()
	body, err = call(capability.TunnelList, map[string]any{}, false)
	mustOK("empty list", err)
	if strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("empty remote inventory was fabricated or null: %s", body)
	}
	plane.mu.Lock()
	plane.emptyList = false
	plane.mu.Unlock()

	// Get: owner readback, foreign and path-like IDs fail closed.
	body, err = call(capability.TunnelGet, map[string]any{"ID": "tunnel_one"}, false)
	mustOK("get", err)
	var got application.ManagedTunnelResult
	mustOK("decode get", json.Unmarshal(body, &got))
	if got.Metadata.ID != "tunnel_one" || got.Configured {
		t.Fatalf("get: %+v", got)
	}
	for _, id := range []string{"tunnel_foreign", "../outside", ""} {
		_, err = call(capability.TunnelGet, map[string]any{"ID": id}, false)
		mustFail("get "+id, err)
	}
	if _, statErr := config.LoadTunnelMetadata("tunnel_foreign"); statErr == nil {
		t.Fatal("foreign tunnel metadata was cached")
	}

	// Create/update with readback; update requires confirmation.
	before := plane.count()
	_, err = call(capability.TunnelUpdate, map[string]any{"ID": "tunnel_one", "Request": map[string]any{"Name": "Renamed"}}, false)
	if requiresDesktopConfirmation(lookupTunnelOwnerSpec(t, capability.TunnelUpdate)) {
		mustCode("unconfirmed update", err, application.ErrorInvalidArgument)
		if plane.count() != before {
			t.Fatal("unconfirmed update reached the control plane")
		}
	}
	body, err = call(capability.TunnelCreate, map[string]any{"Request": map[string]any{"Name": "Created", "Description": "fixture", "WorkspaceIDs": []string{"ws_admin"}}}, true)
	if requiresDesktopConfirmation(lookupTunnelOwnerSpec(t, capability.TunnelCreate)) {
		_, unconfirmed := call(capability.TunnelCreate, map[string]any{"Request": map[string]any{"Name": "Again"}}, false)
		mustCode("unconfirmed create", unconfirmed, application.ErrorInvalidArgument)
	}
	mustOK("create", err)
	var created application.ManagedTunnelResult
	mustOK("decode create", json.Unmarshal(body, &created))
	if created.Metadata.ID != "tunnel_created" || created.Configured {
		t.Fatalf("create: %+v", created)
	}
	body, err = call(capability.TunnelUpdate, map[string]any{"ID": "tunnel_created", "Request": map[string]any{"Name": "Renamed"}}, true)
	mustOK("update", err)
	var updated application.ManagedTunnelResult
	mustOK("decode update", json.Unmarshal(body, &updated))
	if updated.Metadata.Name != "Renamed" {
		t.Fatalf("update: %+v", updated)
	}
	body, err = call(capability.TunnelGet, map[string]any{"ID": "tunnel_created"}, false)
	mustOK("get after update", err)
	mustOK("decode readback", json.Unmarshal(body, &got))
	if got.Metadata.Name != "Renamed" {
		t.Fatalf("remote readback after update: %+v", got)
	}

	// Use: no stored key and no generation request is a typed denial; explicit
	// generation stores the key only in Go; the generic key field stays denied.
	_, err = call(capability.TunnelUse, map[string]any{"id": "tunnel_one"}, false)
	mustCode("unconfirmed use", err, application.ErrorInvalidArgument)
	cleared := false
	_, err = call(capability.TunnelConfigure, map[string]any{"ClearRuntimeKey": true}, true)
	mustOK("clear runtime key", err)
	cleared = true
	_, err = call(capability.TunnelUse, map[string]any{"id": "tunnel_one"}, true)
	var required *application.ManagedTunnelRuntimeKeyRequiredError
	if !cleared || err == nil || !errors.As(err, &required) {
		t.Fatalf("use without key or generation must be a typed key requirement: %v", err)
	}
	body, err = call(capability.TunnelUse, map[string]any{"id": "tunnel_one", "auto_generate_runtime_key": true}, true)
	mustOK("use with generated key", err)
	var used application.ManagedTunnelResult
	mustOK("decode use", json.Unmarshal(body, &used))
	if !used.Configured || used.Metadata.ID != "tunnel_one" {
		t.Fatalf("use: %+v", used)
	}
	loaded, err := config.Load()
	if err != nil || loaded.Tunnel.ID != "tunnel_one" || loaded.Tunnel.APIKey != tunnelOwnerGenerated || !loaded.Tunnel.Enabled {
		t.Fatalf("generated runtime key was not persisted by Go: %v", err)
	}

	// Sync reads metadata with the runtime key and persists it.
	body, err = call(capability.TunnelSync, map[string]any{}, true)
	mustOK("sync", err)
	var synced struct{ ID, Name string }
	mustOK("decode sync", json.Unmarshal(body, &synced))
	if synced.ID != "tunnel_one" || plane.bearerByReq[len(plane.bearerByReq)-1] != "Bearer "+tunnelOwnerGenerated {
		t.Fatalf("sync did not use the configured runtime tunnel: %s", body)
	}

	// Enable/disable/status readback.
	_, err = call(capability.TunnelDisable, map[string]any{}, false)
	mustCode("unconfirmed disable", err, application.ErrorInvalidArgument)
	_, err = call(capability.TunnelDisable, map[string]any{}, true)
	mustOK("disable", err)
	body, err = call(capability.TunnelStatus, map[string]any{}, false)
	mustOK("status", err)
	mustOK("decode status", json.Unmarshal(body, &view))
	if view.Enabled || !view.Configured || !view.RuntimeKeyConfigured || view.ID != "tunnel_one" {
		t.Fatalf("status readback: %+v", view)
	}
	_, err = call(capability.TunnelEnable, map[string]any{}, true)
	mustOK("enable", err)
	body, err = call(capability.TunnelConfigRead, map[string]any{}, false)
	mustOK("config read", err)
	mustOK("decode config read", json.Unmarshal(body, &view))
	if !view.Enabled || view.Connected {
		t.Fatalf("config read readback: %+v", view)
	}

	// Read-only access: Go denies Manage operations; reads keep working.
	plane.mu.Lock()
	plane.manageDeny = true
	plane.mu.Unlock()
	body, err = call(capability.TunnelAdminKeyVerify, map[string]any{}, true)
	mustOK("read-only verify", err)
	mustOK("decode read-only verify", json.Unmarshal(body, &verified))
	if !verified.Status.Access.Read || verified.Status.Access.Manage {
		t.Fatalf("read-only access was not distinguished: %+v", verified)
	}
	before = plane.count()
	for _, denied := range []struct {
		id    capability.ID
		input any
	}{
		{capability.TunnelList, map[string]any{}},
		{capability.TunnelCreate, map[string]any{"Request": map[string]any{"Name": "Nope"}}},
		{capability.TunnelUpdate, map[string]any{"ID": "tunnel_created", "Request": map[string]any{"Name": "Nope"}}},
		{capability.TunnelDelete, map[string]any{"id": "tunnel_created"}},
	} {
		_, err = call(denied.id, denied.input, true)
		if err == nil || !strings.Contains(err.Error(), "Manage") && !errors.Is(err, application.ErrTunnelAdminManageRequired) {
			t.Fatalf("read-only %s was not denied by Manage requirement: %v", denied.id, err)
		}
	}
	if plane.count() != before {
		t.Fatal("manage-denied operations reached the control plane")
	}
	_, err = call(capability.TunnelGet, map[string]any{"ID": "tunnel_one"}, false)
	mustOK("read-only get", err)
	plane.mu.Lock()
	plane.manageDeny = false
	plane.mu.Unlock()
	_, err = call(capability.TunnelAdminKeyVerify, map[string]any{}, true)
	mustOK("restore manage access", err)

	// Delete: confirmation first; deleting a non-selected tunnel with
	// clear_config must not clear the selected runtime configuration.
	before = plane.count()
	_, err = call(capability.TunnelDelete, map[string]any{"id": "tunnel_created"}, false)
	mustCode("unconfirmed delete", err, application.ErrorInvalidArgument)
	if plane.count() != before || !requiresDesktopConfirmation(lookupTunnelOwnerSpec(t, capability.TunnelDelete)) {
		t.Fatal("delete must require confirmation before any remote effect")
	}
	body, err = call(capability.TunnelDelete, map[string]any{"id": "tunnel_created", "clear_config": true}, true)
	mustOK("delete other tunnel", err)
	var deleted application.ManagedTunnelResult
	mustOK("decode delete", json.Unmarshal(body, &deleted))
	if deleted.Cleared || deleted.Metadata.ID != "tunnel_created" {
		t.Fatalf("deleting a non-selected tunnel changed local selection: %+v", deleted)
	}
	if loaded, loadErr := config.Load(); loadErr != nil || loaded.Tunnel.ID != "tunnel_one" || loaded.Tunnel.APIKey == "" {
		t.Fatalf("selected tunnel was disturbed: %v", loadErr)
	}
	if _, loadErr := config.LoadTunnelMetadata("tunnel_created"); loadErr == nil {
		t.Fatal("deleted tunnel metadata remains")
	}
	_, err = call(capability.TunnelGet, map[string]any{"ID": "tunnel_created"}, false)
	mustFail("get deleted tunnel", err)
	body, err = call(capability.TunnelDelete, map[string]any{"id": "tunnel_one", "clear_config": true}, true)
	mustOK("delete selected tunnel", err)
	mustOK("decode selected delete", json.Unmarshal(body, &deleted))
	if !deleted.Cleared {
		t.Fatalf("selected tunnel was not cleared: %+v", deleted)
	}
	if loaded, loadErr := config.Load(); loadErr != nil || loaded.Tunnel.ID != "" || loaded.Tunnel.APIKey != "" {
		t.Fatalf("selected tunnel config remains after confirmed clear: %v", loadErr)
	}
	if !plane.sawMethodPath("DELETE /v1/tunnels/tunnel_one") {
		t.Fatal("selected tunnel deletion did not reach the control plane")
	}

	// Remove the admin key last; status readback shows it is gone.
	body, err = call(capability.TunnelAdminKeyRemove, map[string]any{}, true)
	mustOK("remove admin key", err)
	mustOK("decode removal", json.Unmarshal(body, &adminStatus))
	if adminStatus.KeyConfigured || adminStatus.Configured {
		t.Fatalf("admin key remains after removal: %+v", adminStatus)
	}
	body, err = call(capability.TunnelAdminKeyStatus, map[string]any{}, false)
	mustOK("admin status", err)
	mustOK("decode admin status after removal", json.Unmarshal(body, &adminStatus))
	if adminStatus.KeyConfigured || adminStatus.Verified {
		t.Fatalf("admin readback after removal: %+v", adminStatus)
	}
	_, err = call(capability.TunnelList, map[string]any{}, true)
	mustFail("list after removal", err)
}

func lookupTunnelOwnerSpec(t *testing.T, id capability.ID) capability.Spec {
	t.Helper()
	spec, ok := capability.Lookup(id)
	if !ok {
		t.Fatalf("missing capability %s", id)
	}
	return spec
}
