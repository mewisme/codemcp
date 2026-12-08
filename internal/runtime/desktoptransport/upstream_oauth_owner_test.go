package desktoptransport

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/upstream"
)

func newUpstreamOAuthProvider(t *testing.T) *httptest.Server {
	t.Helper()
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resource, issuer := server.URL+"/mcp", server.URL+"/issuer"
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("WWW-Authenticate", "Bearer resource_metadata=\""+server.URL+"/.well-known/oauth-protected-resource/mcp\", scope=\"read\"")
			w.WriteHeader(http.StatusUnauthorized)
		case "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"resource": resource, "authorization_servers": []string{issuer}})
		case "/.well-known/oauth-authorization-server/issuer":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer": issuer, "authorization_endpoint": server.URL + "/authorize", "token_endpoint": server.URL + "/token",
				"registration_endpoint": server.URL + "/register", "response_types_supported": []string{"code"},
				"grant_types_supported": []string{"authorization_code"}, "token_endpoint_auth_methods_supported": []string{"none"},
				"code_challenge_methods_supported": []string{"S256"}, "authorization_response_iss_parameter_supported": true,
			})
		case "/register":
			w.Header().Set("Content-Type", "application/json")
			var request struct {
				RedirectURIs []string `json:"redirect_uris"`
			}
			_ = json.NewDecoder(r.Body).Decode(&request)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"client_id": "dcr-client", "redirect_uris": request.RedirectURIs,
				"token_endpoint_auth_method": "none", "grant_types": []string{"authorization_code"},
				"response_types": []string{"code"},
			})
		case "/token":
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "DESKTOP_PRIVATE_ACCESS", "refresh_token": "DESKTOP_PRIVATE_REFRESH", "expires_in": 3600})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func TestDesktopUpstreamOAuthManualFlowUsesGoAuthorityAndNeverExposesCredentials(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	provider := newUpstreamOAuthProvider(t)
	manager := upstream.NewManager(nil)
	for _, server := range []upstream.Server{
		{ID: "alpha", Name: "Alpha", Transport: "http", Enabled: true, URL: provider.URL + "/mcp", Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true},
		{ID: "beta", Name: "Beta", Transport: "http", Enabled: true, URL: provider.URL + "/mcp", Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true},
		{ID: "static-bearer", Name: "Static", Transport: "http", Enabled: true, URL: provider.URL + "/mcp", BearerTokenEnvVar: "CM_SECRET_STATIC_UPSTREAM_TOKEN", Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true},
		{ID: "static-header", Name: "Header", Transport: "http", Enabled: true, URL: provider.URL + "/mcp", Headers: map[string]string{"Authorization": "Bearer fixed"}, Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true},
		{ID: "no-auth", Name: "NoAuth", Transport: "http", Enabled: true, URL: provider.URL + "/mcp", Auth: upstream.AuthConfig{Type: "none"}, AllowPrivateNetwork: true},
	} {
		if err := manager.Add(server); err != nil {
			t.Fatal(err)
		}
	}
	oauthStore := mcpoauth.NewStoreWithClient(filepath.Join(t.TempDir(), "oauth.json"), provider.Client())
	flows := mcpoauth.NewFlowManager(oauthStore)
	if err := application.BindRemoteOperatorOperations(harness.dispatcher, application.RemoteOperatorServices{
		OAuth: oauthStore, OAuthFlows: flows, Upstream: manager,
	}); err != nil {
		t.Fatal(err)
	}
	secrets := []string{"DESKTOP_PRIVATE_ACCESS", "DESKTOP_PRIVATE_REFRESH", "DESKTOP_CODE"}
	call := func(id capability.ID, input any, confirmed bool) ([]byte, error) {
		t.Helper()
		body, err := harness.call(id, input, confirmed)
		for _, secret := range secrets {
			if bytes.Contains(body, []byte(secret)) || (err != nil && strings.Contains(err.Error(), secret)) {
				t.Fatalf("%s disclosed OAuth material", id)
			}
		}
		return body, err
	}
	// Unknown-session completion is denied by the Go owner even when the
	// Desktop request carries no confirmation (the UI always sends one).
	if _, err := harness.call(capability.UpstreamAuthComplete, map[string]any{"id": "alpha", "session_id": "not-a-session", "callback_url": "http://127.0.0.1/callback?code=DESKTOP_CODE"}, false); err == nil {
		t.Fatal("completion with an unknown session succeeded")
	}

	// Go refuses to start a flow it cannot honestly complete.
	for _, denied := range []struct {
		name  string
		input map[string]any
	}{
		{"missing id", map[string]any{}},
		{"unknown server", map[string]any{"id": "missing"}},
		{"static bearer conflict", map[string]any{"id": "static-bearer"}},
		{"static authorization header conflict", map[string]any{"id": "static-header"}},
		{"oauth disabled", map[string]any{"id": "no-auth"}},
		{"retired admin redirect origin", map[string]any{"id": "alpha", "redirect_origin": "http://127.0.0.1:37422"}},
	} {
		if _, err := call(capability.UpstreamAuthLogin, denied.input, true); err == nil {
			t.Fatalf("login accepted %s", denied.name)
		}
	}
	if _, err := call(capability.UpstreamAuthLogin, map[string]any{"id": "alpha", "unknown": true}, true); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("login accepted an unknown field: %v", err)
	}

	body, err := call(capability.UpstreamAuthLogin, map[string]any{"id": "alpha"}, true)
	if err != nil {
		t.Fatalf("login failed: %v", err)
	}
	var session mcpoauth.FlowSession
	if err := json.Unmarshal(body, &session); err != nil || session.ID == "" || session.AuthorizationURL == "" {
		t.Fatalf("login session: %s err=%v", body, err)
	}
	authorization, _ := url.Parse(session.AuthorizationURL)
	redirect := authorization.Query().Get("redirect_uri")
	if redirect != mcpoauth.DefaultManualRedirectURI {
		t.Fatalf("login used a non-manual redirect %q", redirect)
	}
	callback, _ := url.Parse(redirect)
	callback.RawQuery = url.Values{
		"state": {authorization.Query().Get("state")}, "code": {"DESKTOP_CODE"}, "iss": {provider.URL + "/issuer"},
	}.Encode()
	complete := func(id string) ([]byte, error) {
		return call(capability.UpstreamAuthComplete, map[string]any{"id": id, "session_id": session.ID, "callback_url": callback.String()}, true)
	}
	if _, err := complete("beta"); err == nil {
		t.Fatal("callback completed for a different upstream server")
	}
	if _, err := call(capability.UpstreamAuthComplete, map[string]any{"id": "alpha", "session_id": session.ID, "callback_url": callback.String(), "extra": 1}, true); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("complete accepted an unknown field: %v", err)
	}
	if _, err := call(capability.UpstreamAuthComplete, map[string]any{"id": "alpha", "session_id": "unknown-session", "callback_url": callback.String()}, true); err == nil {
		t.Fatal("callback completed with an unknown session")
	}
	status, err := oauthStore.Status("alpha")
	if err != nil || status.Configured {
		t.Fatalf("rejected callbacks mutated credentials: %+v err=%v", status, err)
	}
	body, err = complete("alpha")
	if err != nil {
		t.Fatalf("complete failed: %v", err)
	}
	var completed mcpoauth.Status
	if err := json.Unmarshal(body, &completed); err != nil || completed.ServerID != "alpha" || !completed.Configured || !completed.HasRefreshToken {
		t.Fatalf("completion projection: %s err=%v", body, err)
	}
	if _, err := complete("alpha"); err == nil {
		t.Fatal("callback replay completed")
	}
	if other, err := oauthStore.Status("beta"); err != nil || other.Configured {
		t.Fatalf("completion leaked into another server: %+v err=%v", other, err)
	}

	// Logout is confirmed, scoped to the selected server and idempotent.
	body, err = call(capability.UpstreamAuthLogout, map[string]any{"id": "alpha"}, true)
	if err != nil {
		t.Fatalf("logout failed: %v", err)
	}
	var loggedOut mcpoauth.Status
	if err := json.Unmarshal(body, &loggedOut); err != nil || loggedOut.ServerID != "alpha" || loggedOut.Configured || loggedOut.HasRefreshToken {
		t.Fatalf("logout projection: %s err=%v", body, err)
	}
	if stored, err := oauthStore.Status("alpha"); err != nil || stored.Configured {
		t.Fatalf("logout left credentials: %+v err=%v", stored, err)
	}
	if _, err := call(capability.UpstreamAuthLogout, map[string]any{"id": "alpha"}, true); err != nil {
		t.Fatalf("repeat logout was not idempotent: %v", err)
	}
}
