package upstream

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestHTTPBearerEnvironmentImportsIntoSelectedSecretRoot(t *testing.T) {
	runtimeRoot := t.TempDir()
	selectedRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", runtimeRoot)
	t.Setenv("CM_SECRET_UPSTREAM_TEST_BEARER", "first-bearer")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer first-bearer" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var request rpcRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": request.ID, "result": map[string]any{"capabilities": map[string]any{}}})
	}))
	defer server.Close()
	client := NewNativeClientWithOAuthStore(mcpoauth.NewStore(filepath.Join(selectedRoot, "oauth.json")))
	target := Server{ID: "sample", Name: "Sample", Enabled: true, Transport: "http", URL: server.URL, Expose: "all", AllowPrivateNetwork: true, BearerTokenEnvVar: "CM_SECRET_UPSTREAM_TEST_BEARER"}
	if err := client.Connect(t.Context(), target); err != nil {
		t.Fatal(err)
	}
	if err := client.Close(context.Background(), target.ID); err != nil {
		t.Fatal(err)
	}
	account := upstreamSecretName(target.ID, "bearer-env", target.BearerTokenEnvVar)
	stored, err := secretstore.New(selectedRoot).Get(account)
	if err != nil || stored != "first-bearer" {
		t.Fatalf("wrong root/token: %q %v", stored, err)
	}
	if _, err := secretstore.New(runtimeRoot).Get(account); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("global config root unexpectedly used: %v", err)
	}
	t.Setenv("CM_SECRET_UPSTREAM_TEST_BEARER", "")
	if err := client.Connect(t.Context(), target); err != nil {
		t.Fatalf("stored bearer not reused: %v", err)
	}
	if err := client.Close(context.Background(), target.ID); err != nil {
		t.Fatal(err)
	}
}
