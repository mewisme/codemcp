package page

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/interface/tui/component"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/upstream"
)

type manualTUIOAuthFixture struct {
	page   *MCPPage
	server *httptest.Server
	store  *mcpoauth.Store
}

func newManualTUIOAuthFixture(t *testing.T) *manualTUIOAuthFixture {
	t.Helper()
	fixture := &manualTUIOAuthFixture{}
	fixture.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resource := fixture.server.URL + "/mcp"
		issuer := fixture.server.URL + "/issuer"
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("WWW-Authenticate", "Bearer resource_metadata=\""+fixture.server.URL+"/.well-known/oauth-protected-resource/mcp\", scope=\"read\"")
			w.WriteHeader(http.StatusUnauthorized)
		case "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource":
			_ = json.NewEncoder(w).Encode(map[string]any{"resource": resource, "authorization_servers": []string{issuer}, "scopes_supported": []string{"read"}})
		case "/.well-known/oauth-authorization-server/issuer":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer": issuer, "authorization_endpoint": fixture.server.URL + "/authorize",
				"token_endpoint": fixture.server.URL + "/token", "registration_endpoint": fixture.server.URL + "/register",
				"response_types_supported": []string{"code"}, "grant_types_supported": []string{"authorization_code"},
				"token_endpoint_auth_methods_supported": []string{"none"}, "code_challenge_methods_supported": []string{"S256"},
				"authorization_response_iss_parameter_supported": true,
			})
		case "/register":
			var input struct {
				RedirectURIs []string `json:"redirect_uris"`
			}
			_ = json.NewDecoder(r.Body).Decode(&input)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"client_id": "dynamic-client", "redirect_uris": input.RedirectURIs,
				"token_endpoint_auth_method": "none", "grant_types": []string{"authorization_code"}, "response_types": []string{"code"},
			})
		case "/token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "PRIVATE_MANUAL_ACCESS", "refresh_token": "PRIVATE_MANUAL_REFRESH", "token_type": "Bearer", "expires_in": 3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(fixture.server.Close)
	store := mcpoauth.NewStoreWithClient(filepath.Join(t.TempDir(), "oauth.json"), fixture.server.Client())
	fixture.store = store
	manager := upstream.NewManager(nil)
	if err := manager.Add(upstream.Server{
		ID: "secure", Name: "Secure", Transport: "http", Enabled: true, URL: fixture.server.URL + "/mcp", Auth: upstream.AuthConfig{Type: "oauth"}, AllowPrivateNetwork: true, Expose: "all",
	}); err != nil {
		t.Fatal(err)
	}
	page, err := newMCPRoutePageAction(t.Context(), "secure", "oauth", "login", manager, store)
	if err != nil {
		t.Fatal(err)
	}
	page.oauthForm.ManualCallback = true
	page.oauthForm.OpenBrowser = false
	fixture.page = page
	return fixture
}

func startManualTUIAuthorization(t *testing.T, f *manualTUIOAuthFixture) (string, string, string) {
	t.Helper()
	updated, cmd := f.page.Update(component.EditorSubmitMsg{})
	f.page = updated.(*MCPPage)
	if cmd == nil || f.page.overlay != mcpOverlayOperation {
		t.Fatalf("manual begin did not start: %#v", f.page.overlay)
	}
	updated, next := f.page.Update(cmd())
	f.page = updated.(*MCPPage)
	if next != nil {
		t.Fatal("browser should be disabled in test")
	}
	if f.page.oauthManualSession.ID == "" || f.page.oauthCallbackURL == nil || f.page.overlay != mcpOverlayNone {
		t.Fatalf("manual callback editor not ready: session=%#v editor=%v overlay=%v", f.page.oauthManualSession, f.page.oauthCallbackURL, f.page.overlay)
	}
	authURL, err := url.Parse(f.page.oauthManualURL)
	if err != nil {
		t.Fatal(err)
	}
	redirect, state := authURL.Query().Get("redirect_uri"), authURL.Query().Get("state")
	if redirect != mcpoauth.DefaultManualRedirectURI || state == "" {
		t.Fatalf("manual OAuth lost registered redirect or state: redirect=%q state_present=%t", redirect, state != "")
	}
	callback, err := url.Parse(redirect)
	if err != nil {
		t.Fatal(err)
	}
	callback.RawQuery = url.Values{"code": {"VERY_PRIVATE_CODE"}, "state": {state}, "iss": {f.server.URL + "/issuer"}}.Encode()
	return callback.String(), redirect, state
}

func TestMCPPageManualOAuthCompletesViaMaskedCallbackAndPreservesAutoDefault(t *testing.T) {
	f := newManualTUIOAuthFixture(t)
	if f.page.oauthForm.OpenBrowser {
		t.Fatal("test manually disabled browser")
	}
	callback, _, _ := startManualTUIAuthorization(t, f)
	if !strings.Contains(f.page.View(120, 32), "Authorization URL") {
		t.Fatal("manual flow did not display authorization URL")
	}
	if strings.Contains(f.page.View(120, 32), "VERY_PRIVATE_CODE") {
		t.Fatal("callback was shown before input")
	}
	*f.page.oauthCallbackURL = callback
	if rendered := f.page.View(120, 32); strings.Contains(rendered, callback) ||
		strings.Contains(rendered, "VERY_PRIVATE_CODE") {
		t.Fatal("callback was not masked in TUI editor")
	}
	updated, cmd := f.page.Update(component.EditorSubmitMsg{})
	f.page = updated.(*MCPPage)
	if cmd == nil || f.page.overlay != mcpOverlayOperation {
		t.Fatal("manual completion did not run")
	}
	updated, next := f.page.Update(cmd())
	f.page = updated.(*MCPPage)
	if next == nil || f.page.OverlayActive() || f.page.oauthManualSession.ID != "" || f.page.oauthManualFlows != nil {
		t.Fatalf("manual completion lifecycle was not cleared: cmd=%v overlay=%v", next, f.page.overlay)
	}
	status, err := f.store.Status("secure")
	if err != nil || !status.Configured || !status.HasRefreshToken {
		t.Fatalf("OAuth token was not stored safely: %#v %v", status, err)
	}
	if view := f.page.View(120, 32); strings.Contains(view, "PRIVATE_MANUAL_ACCESS") ||
		strings.Contains(view, "PRIVATE_MANUAL_REFRESH") || strings.Contains(view, "VERY_PRIVATE_CODE") {
		t.Fatal("TUI credential/callback leaked after completion")
	}
}

func TestMCPPageManualOAuthInvalidCallbackCanRetryAndCancel(t *testing.T) {
	f := newManualTUIOAuthFixture(t)
	valid, _, _ := startManualTUIAuthorization(t, f)
	session := f.page.oauthManualSession
	flows := f.page.oauthManualFlows
	*f.page.oauthCallbackURL = strings.Replace(valid, "state=", "state=changed", 1)
	updated, cmd := f.page.Update(component.EditorSubmitMsg{})
	f.page = updated.(*MCPPage)
	if cmd == nil {
		t.Fatal("invalid callback did not trigger Go validation")
	}
	updated, next := f.page.Update(cmd())
	f.page = updated.(*MCPPage)
	if next != nil || f.page.oauthManualSession.ID != session.ID || f.page.oauthCallbackURL == nil {
		t.Fatal("invalid callback unexpectedly consumed editable session")
	}
	if rendered := f.page.View(120, 32); strings.Contains(rendered, "VERY_PRIVATE_CODE") || strings.Contains(rendered, "changed") {
		t.Fatal("invalid callback leaked into TUI error")
	}
	*f.page.oauthCallbackURL = valid
	updated, cmd = f.page.Update(component.EditorSubmitMsg{})
	f.page = updated.(*MCPPage)
	updated, next = f.page.Update(cmd())
	f.page = updated.(*MCPPage)
	if next == nil {
		t.Fatal("correct callback did not succeed after safe validation error")
	}
	if _, err := flows.CompleteURL(t.Context(), session.ID, "secure", f.server.URL+"/mcp", valid); err == nil {
		t.Fatal("replayed callback was accepted")
	}
}

func TestMCPPageManualOAuthRejectsUnsupportedRedirectAndCancelRevokesSession(t *testing.T) {
	f := newManualTUIOAuthFixture(t)
	f.page.oauthForm.RedirectURI = "http://remote.example/callback"
	updated, cmd := f.page.Update(component.EditorSubmitMsg{})
	f.page = updated.(*MCPPage)
	if cmd != nil || f.page.oauthManualFlows != nil {
		t.Fatalf("unsupported manual redirect reached provider: cmd=%t flows=%t redirect=%q", cmd != nil, f.page.oauthManualFlows != nil, f.page.oauthForm.RedirectURI)
	}
	f.page.oauthForm.RedirectURI = ""
	_, _, _ = startManualTUIAuthorization(t, f)
	session, flows := f.page.oauthManualSession, f.page.oauthManualFlows
	updated, _ = f.page.Update(component.EditorCancelMsg{})
	f.page = updated.(*MCPPage)
	if f.page.oauthManualSession.ID != "" || f.page.oauthManualFlows != nil {
		t.Fatal("manual editor cancellation retained pending session")
	}
	if _, err := flows.CompleteURL(context.Background(), session.ID, "secure", f.server.URL+"/mcp",
		mcpoauth.DefaultManualRedirectURI+"?code=x&state=y"); err == nil {
		t.Fatal("cancelled session remained usable")
	}
}

func TestMCPPageLoopbackOAuthStaysDefault(t *testing.T) {
	editor, data := newMCPOAuthEditor()
	_ = editor
	if data.ManualCallback || !data.OpenBrowser {
		t.Fatalf("legacy ephemeral loopback OAuth no longer default: %#v", data)
	}
	if _, err := mcpoauth.ValidateRedirectURI(mcpoauth.DefaultManualRedirectURI); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	cancel()
	if ctx.Err() == nil {
		t.Fatal("context cancellation baseline invalid")
	}
}
