package oauth

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type manualOAuthFixture struct {
	manager       *FlowManager
	store         *Store
	server        *httptest.Server
	mu            sync.Mutex
	registered    string
	tokenRedirect string
	tokenVerifier string
	tokenCalls    int
}

func newManualOAuthFixture(t *testing.T) *manualOAuthFixture {
	t.Helper()
	fixture := &manualOAuthFixture{}
	fixture.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := fixture.server.URL + "/issuer"
		resource := fixture.server.URL + "/mcp"
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("WWW-Authenticate", fmt.Sprintf("Bearer resource_metadata=%q, scope=\"read\"", fixture.server.URL+"/.well-known/oauth-protected-resource/mcp"))
			w.WriteHeader(http.StatusUnauthorized)
		case "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"resource": resource, "authorization_servers": []string{issuer}, "scopes_supported": []string{"read"},
			})
		case "/.well-known/oauth-authorization-server/issuer":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer": issuer, "authorization_endpoint": fixture.server.URL + "/authorize", "token_endpoint": fixture.server.URL + "/token",
				"registration_endpoint": fixture.server.URL + "/register", "response_types_supported": []string{"code"},
				"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
				"token_endpoint_auth_methods_supported": []string{"none"}, "code_challenge_methods_supported": []string{"S256"},
				"authorization_response_iss_parameter_supported": true,
				"client_id_metadata_document_supported":          true,
			})
		case "/register":
			w.Header().Set("Content-Type", "application/json")
			var registration struct {
				RedirectURIs []string `json:"redirect_uris"`
			}
			_ = json.NewDecoder(r.Body).Decode(&registration)
			fixture.mu.Lock()
			if len(registration.RedirectURIs) > 0 {
				fixture.registered = registration.RedirectURIs[0]
			}
			fixture.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"client_id": "dcr-client", "token_endpoint_auth_method": "none",
				"redirect_uris": registration.RedirectURIs, "grant_types": []string{"authorization_code"},
				"response_types": []string{"code"},
			})
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_ = r.ParseForm()
			fixture.mu.Lock()
			fixture.tokenRedirect = r.Form.Get("redirect_uri")
			fixture.tokenVerifier = r.Form.Get("code_verifier")
			fixture.tokenCalls++
			fixture.mu.Unlock()
			if r.Form.Get("code") == "reject" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": "TOKEN_SECRET_IN_ERROR"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "ACCESS_SECRET", "refresh_token": "REFRESH_SECRET",
				"token_type": "Bearer", "expires_in": 3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(fixture.server.Close)
	fixture.store = NewStoreWithClient(filepath.Join(t.TempDir(), "oauth.json"), fixture.server.Client())
	fixture.manager = NewFlowManager(fixture.store)
	return fixture
}

func (f *manualOAuthFixture) begin(t *testing.T, id string, redirectURI string, config func(*LoginConfig)) (FlowSession, string) {
	t.Helper()
	login := LoginConfig{ServerID: id, ServerURL: f.server.URL + "/mcp"}
	if config != nil {
		config(&login)
	}
	session, err := f.manager.BeginManual(context.Background(), login, redirectURI, "")
	if err != nil {
		t.Fatalf("begin manual login: %v", err)
	}
	authURL, err := url.Parse(session.AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	query := authURL.Query()
	if query.Get("redirect_uri") != redirectURI || query.Get("state") == "" || query.Get("code_challenge") == "" {
		t.Fatal("authorization request lost exact redirect URI, state, or PKCE")
	}
	callback, _ := url.Parse(redirectURI)
	callback.RawQuery = url.Values{
		"code": {"GOOD_CODE"}, "state": {query.Get("state")}, "iss": {f.server.URL + "/issuer"},
	}.Encode()
	return session, callback.String()
}

func TestManualOAuthCallbackValidatesURLBeforeConsumingSession(t *testing.T) {
	f := newManualOAuthFixture(t)
	uri := DefaultManualRedirectURI
	session, valid := f.begin(t, "alpha", uri, nil)
	parsed, _ := url.Parse(valid)
	query := parsed.Query()
	tests := []struct {
		name string
		url  string
	}{
		{"empty", ""},
		{"relative", "/oauth/callback?code=secret"},
		{"wrong scheme", strings.Replace(valid, "http://", "https://", 1)},
		{"wrong host", strings.Replace(valid, "127.0.0.1", "localhost", 1)},
		{"wrong port", strings.Replace(valid, ":37423/", ":37424/", 1)},
		{"wrong path", strings.Replace(valid, "/oauth/callback?", "/oauth/wrong?", 1)},
		{"extra path", strings.Replace(valid, "/oauth/callback?", "/oauth/callback/sub?", 1)},
		{"userinfo", strings.Replace(valid, "127.0.0.1", "person@127.0.0.1", 1)},
		{"fragment", valid + "#token-fragment"},
		{"bad encoding", uri + "?state=%ZZ&code=GOOD_CODE"},
		{"missing state", uri + "?code=GOOD_CODE"},
		{"wrong state", uri + "?state=wrong&code=GOOD_CODE"},
		{"duplicate state", valid + "&state=other"},
		{"duplicate code", valid + "&code=secret"},
		{"duplicate issuer", valid + "&iss=https://another.example"},
		{"duplicate error", valid + "&error=denied&error=other"},
		{"duplicate description", valid + "&error_description=a&error_description=b"},
		{"no code", uri + "?state=" + url.QueryEscape(query.Get("state"))},
		{"wrong issuer", uri + "?state=" + url.QueryEscape(query.Get("state")) + "&code=GOOD_CODE&iss=https://wrong.example"},
		{"missing issuer", uri + "?state=" + url.QueryEscape(query.Get("state")) + "&code=GOOD_CODE"},
		{"both code and error", valid + "&error=access_denied"},
		{"description without error", valid + "&error_description=private"},
		{"too large", valid + strings.Repeat("x", maxCallbackURLBytes)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", test.url)
			if err == nil {
				t.Fatal("untrusted callback was accepted")
			}
			if strings.Contains(err.Error(), "GOOD_CODE") || strings.Contains(err.Error(), "REFRESH_SECRET") {
				t.Fatal("callback leaked authorization material in error")
			}
			if _, exists := f.manager.sessions[session.ID]; !exists {
				t.Fatal("rejected callback consumed pending session")
			}
		})
	}
	credential, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", valid)
	if err != nil {
		t.Fatal(err)
	}
	if credential.AccessToken != "ACCESS_SECRET" {
		t.Fatal("valid callback did not exchange token")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.registered != uri || f.tokenRedirect != uri || f.tokenVerifier == "" || f.tokenCalls != 1 {
		t.Fatalf("DCR/PKCE redirect mismatch: registered=%q token_redirect=%q verifier=%t calls=%d", f.registered, f.tokenRedirect, f.tokenVerifier != "", f.tokenCalls)
	}
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", valid); err == nil {
		t.Fatal("replayed callback succeeded")
	}
	if status, err := f.store.Status("alpha"); err != nil || !status.Configured {
		t.Fatalf("credential status after completion: %#v %v", status, err)
	}
}

func TestManualOAuthCallbackEnforcesServerAndSessionLifecycle(t *testing.T) {
	f := newManualOAuthFixture(t)
	session, valid := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	for _, identity := range []struct{ id, url string }{
		{"beta", f.server.URL + "/mcp"}, {"alpha", "https://changed.example/mcp"},
	} {
		if _, err := f.manager.CompleteURL(context.Background(), session.ID, identity.id, identity.url, valid); err == nil {
			t.Fatal("cross-upstream or changed server URL was accepted")
		}
	}
	differentRuntime := NewFlowManager(f.store)
	if _, err := differentRuntime.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", valid); err == nil {
		t.Fatal("callback from another runtime was accepted")
	}
	f.manager.Cancel(session.ID)
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", valid); err == nil {
		t.Fatal("cancelled session was accepted")
	}
	expired, callback := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	f.manager.now = func() time.Time { return time.Now().Add(20 * time.Minute) }
	if _, err := f.manager.CompleteURL(context.Background(), expired.ID, "alpha", f.server.URL+"/mcp", callback); err == nil {
		t.Fatal("expired session was accepted")
	}
	f.manager.now = time.Now
}

func TestManualOAuthCallbackDenialAndFailedExchangeAreSingleUseAndSafe(t *testing.T) {
	f := newManualOAuthFixture(t)
	session, valid := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	denied := strings.Replace(valid, "code=GOOD_CODE", "error=access_denied&error_description=PRIVATE_USER_MESSAGE", 1)
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", denied); err == nil ||
		strings.Contains(err.Error(), "PRIVATE_USER_MESSAGE") {
		t.Fatalf("denial response leaked user data or succeeded: %v", err)
	}
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", valid); err == nil {
		t.Fatal("denied flow was reusable")
	}
	failed, callback := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	failedCallback := strings.Replace(callback, "code=GOOD_CODE", "code=reject", 1)
	if _, err := f.manager.CompleteURL(context.Background(), failed.ID, "alpha", f.server.URL+"/mcp", failedCallback); err == nil ||
		strings.Contains(err.Error(), "TOKEN_SECRET_IN_ERROR") {
		t.Fatalf("token endpoint error was leaked or accepted: %v", err)
	}
	if _, err := f.manager.CompleteURL(context.Background(), failed.ID, "alpha", f.server.URL+"/mcp", callback); err == nil {
		t.Fatal("failed exchange was reusable")
	}
	if status, err := f.store.Status("alpha"); err != nil || status.Configured {
		t.Fatalf("failed exchange unexpectedly persisted credential: %#v %v", status, err)
	}
}

func TestManualOAuthCallbackConcurrentReplayExchangesOnlyOnce(t *testing.T) {
	f := newManualOAuthFixture(t)
	session, callback := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	const requests = 12
	var work sync.WaitGroup
	work.Add(requests)
	successes := make(chan bool, requests)
	for i := 0; i < requests; i++ {
		go func() {
			defer work.Done()
			_, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", callback)
			successes <- err == nil
		}()
	}
	work.Wait()
	close(successes)
	completed := 0
	for success := range successes {
		if success {
			completed++
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if completed != 1 || f.tokenCalls != 1 {
		t.Fatalf("concurrent replay succeeded %d times with %d exchanges", completed, f.tokenCalls)
	}
}

func TestManualOAuthCallbackSupportsPreregisteredAndCIMD(t *testing.T) {
	for _, tc := range []struct {
		name, registration string
		config             func(*LoginConfig)
	}{
		{name: "preregistered", registration: "preregistered", config: func(c *LoginConfig) { c.ClientID = "public-client" }},
		{name: "client metadata", registration: "cimd", config: func(c *LoginConfig) { c.ClientMetadataURL = "https://client.example/metadata.json" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newManualOAuthFixture(t)
			uri := "https://redirect.example/oauth/registered"
			session, callback := f.begin(t, "alpha", uri, tc.config)
			credential, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", callback)
			if err != nil {
				t.Fatal(err)
			}
			if credential.Registration != tc.registration {
				t.Fatalf("registration=%q want %q", credential.Registration, tc.registration)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.registered != "" || f.tokenRedirect != uri || f.tokenVerifier == "" {
				t.Fatalf("registration mode unexpectedly used DCR or changed redirect URI: registered=%q redirect=%q", f.registered, f.tokenRedirect)
			}
		})
	}
}

func TestManualOAuthCallbackCredentialPersistenceFailureDoesNotExposeSecrets(t *testing.T) {
	f := newManualOAuthFixture(t)
	session, callback := f.begin(t, "alpha", DefaultManualRedirectURI, nil)
	// Store.Put must fail safely even after a successful token exchange.
	if err := os.Mkdir(f.store.path, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", callback); err == nil ||
		strings.Contains(err.Error(), "GOOD_CODE") || strings.Contains(err.Error(), "ACCESS_SECRET") || strings.Contains(err.Error(), "REFRESH_SECRET") {
		t.Fatalf("OAuth persistence failure leaked credentials or was accepted: %v", err)
	}
	if _, err := f.manager.CompleteURL(context.Background(), session.ID, "alpha", f.server.URL+"/mcp", callback); err == nil {
		t.Fatal("OAuth flow reused after failed credential persistence")
	}
}

func TestManualRedirectURIDeniesCredentialsAndQuery(t *testing.T) {
	for _, input := range []string{
		"", "/oauth/callback", "http://remote.example/oauth/callback",
		"ftp://127.0.0.1/oauth/callback", "http://person@127.0.0.1/oauth/callback",
		"https://redirect.example/callback?secret=1", "https://redirect.example/callback#fragment",
		"https://redirect.example/callback?", "http://localhost/callback%ZZ",
	} {
		if uri, err := ValidateRedirectURI(input); err == nil {
			t.Fatalf("unsafe redirect URI accepted: %q -> %q", input, uri)
		}
	}
}
