package application

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

func TestConfigOverviewDetectsCredentialRotationWhenRuntimeReloadFails(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })

	initial, err := Initialize(InitOptions{Context: t.Context()})
	if err != nil {
		t.Fatal(err)
	}
	runningConfig, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	runningFingerprint, err := config.RuntimeFingerprint(runningConfig)
	if err != nil {
		t.Fatal(err)
	}
	var reloadCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer local-control-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/status":
			_ = json.NewEncoder(w).Encode(runtimecontrol.RuntimeStatus{PID: os.Getpid(), ConfigFingerprint: runningFingerprint})
		case "/reload":
			reloadCalls.Add(1)
			http.Error(w, "reload unavailable", http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	writeRuntimeState(t, root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "local-control-token", ConfigRoot: root,
	})

	before, err := LoadConfigOverview(t.Context())
	if err != nil || !before.RuntimeRunning || before.RuntimeSync.State != ConfigRuntimeCurrent {
		t.Fatalf("initial running config not current: state=%s err=%v", before.RuntimeSync.State, err)
	}
	rotated, err := Initialize(InitOptions{Context: t.Context(), Force: true})
	if err != nil || !rotated.RuntimeSyncPending || rotated.MCPToken == "" || rotated.MCPToken == initial.MCPToken {
		t.Fatalf("failed runtime reload did not preserve committed credential: pending=%t err=%v", rotated.RuntimeSyncPending, err)
	}
	stored, err := config.Load()
	if err != nil || !auth.VerifyToken(rotated.MCPToken, stored.HTTP.MCP.Auth.TokenHash) {
		t.Fatalf("persisted credential did not match the committed token: %v", err)
	}
	previousWithoutCredential, nextWithoutCredential := runningConfig, stored
	previousWithoutCredential.HTTP.MCP.Auth.TokenHash = ""
	nextWithoutCredential.HTTP.MCP.Auth.TokenHash = ""
	if !reflect.DeepEqual(previousWithoutCredential, nextWithoutCredential) {
		t.Fatal("force init changed settings unrelated to the MCP credential")
	}
	after, err := LoadConfigOverview(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !after.RuntimeRunning || after.RuntimeSync.State != ConfigRuntimePending ||
		after.RuntimeSync.RuntimeFingerprint != runningFingerprint ||
		after.RuntimeSync.PersistedFingerprint == runningFingerprint || reloadCalls.Load() != 1 {
		t.Fatalf("runtime sync did not detect stale credentials: state=%s running=%t reloads=%d", after.RuntimeSync.State, after.RuntimeRunning, reloadCalls.Load())
	}
	statusJSON, err := json.Marshal(after.RuntimeSync)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(statusJSON), rotated.MCPToken) || strings.Contains(string(statusJSON), stored.HTTP.MCP.Auth.TokenHash) {
		t.Fatal("runtime sync status exposed credential material")
	}
}
