package application

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestUpstreamOAuthManualCallbackDispatchUsesGoAuthorityWithoutAdminHTTP(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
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
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "PRIVATE_ACCESS_TOKEN", "refresh_token": "PRIVATE_REFRESH_TOKEN", "expires_in": 3600})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	upstreamManager := upstream.NewManager(nil)
	if err := upstreamManager.Add(upstream.Server{
		ID: "alpha", Name: "Alpha", Transport: "http", Enabled: true, URL: server.URL + "/mcp",
		Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true,
	}); err != nil {
		t.Fatal(err)
	}
	oauthStore := mcpoauth.NewStoreWithClient(filepath.Join(t.TempDir(), "oauth.json"), server.Client())
	flows := mcpoauth.NewFlowManager(oauthStore)
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{
		OAuth: oauthStore, OAuthFlows: flows, Upstream: upstreamManager,
	}); err != nil {
		t.Fatal(err)
	}
	legacy := capability.ID("oauth.callback.complete")
	if dispatcher.Bound(legacy) {
		t.Fatal("protocol-only Admin HTTP callback became an operator operation")
	}
	spec, ok := capability.Lookup(capability.UpstreamAuthComplete)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || spec.Risk != capability.RiskSensitive {
		t.Fatalf("OAuth operator capability is not protected: %#v", spec)
	}
	ctx := WithOperationInterface(context.Background(), OperationInterfaceDesktop)
	start, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthLogin,
		Input: json.RawMessage(`{}`)})
	if err == nil {
		t.Fatal("missing upstream identifier unexpectedly accepted")
	}
	start, err = dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthLogin,
		Input: UpstreamOAuthInput{ID: "alpha"}})
	if err != nil {
		t.Fatal(err)
	}
	flow := start.Value.(mcpoauth.FlowSession)
	authURL, _ := url.Parse(flow.AuthorizationURL)
	redirectURI := authURL.Query().Get("redirect_uri")
	if redirectURI != mcpoauth.DefaultManualRedirectURI || strings.Contains(redirectURI, "37422") {
		t.Fatalf("login still depends on Admin HTTP redirect: %q", redirectURI)
	}
	callback, _ := url.Parse(redirectURI)
	callback.RawQuery = url.Values{
		"state": {authURL.Query().Get("state")}, "code": {"PRIVATE_CODE"}, "iss": {server.URL + "/issuer"},
	}.Encode()
	completion := UpstreamOAuthCompleteInput{ID: "alpha", SessionID: flow.ID, CallbackURL: callback.String()}
	if _, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthComplete,
		Input: UpstreamOAuthCompleteInput{ID: "beta", SessionID: flow.ID, CallbackURL: callback.String()}}); err == nil {
		t.Fatal("cross-server callback completed")
	}
	if _, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthComplete,
		Input: json.RawMessage(`{"id":"alpha","session_id":"x","callback_url":"unsafe","unknown":true}`)}); ErrorCodeOf(err) != ErrorInvalidArgument {
		t.Fatalf("unknown input field passed strict schema: %v", err)
	}
	done, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthComplete, Input: completion})
	if err != nil {
		t.Fatal(err)
	}
	status, ok := done.Value.(mcpoauth.Status)
	if !ok || !status.Configured || !status.HasRefreshToken || status.ServerID != "alpha" {
		t.Fatalf("completion returned wrong configured-state projection: %#v", done.Value)
	}
	body, err := json.Marshal(done.Value)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"PRIVATE_CODE", "PRIVATE_ACCESS_TOKEN", "PRIVATE_REFRESH_TOKEN", callback.String()} {
		if strings.Contains(string(body), secret) {
			t.Fatal("operator response exposed callback URL or OAuth credential")
		}
	}
	if _, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthComplete, Input: completion}); err == nil {
		t.Fatal("replay via dispatcher succeeded")
	}
	if stored, err := oauthStore.Status("alpha"); err != nil || !stored.Configured {
		t.Fatalf("OAuth credentials were not stored: %#v %v", stored, err)
	}
	// The obsolete Admin redirect_origin must not mint a new, unusable login
	// link after its HTTP callback listener has been retired.
	_, err = dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.UpstreamAuthLogin,
		Input: UpstreamOAuthInput{ID: "alpha", RedirectOrigin: "http://127.0.0.1:37422"}})
	if err == nil || !strings.Contains(err.Error(), "redirect_uri") {
		t.Fatalf("legacy Admin redirect origin was not rejected with migration guidance: %v", err)
	}
}
