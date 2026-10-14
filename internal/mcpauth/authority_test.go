package mcpauth

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

const oauthTestIssuer = "http://127.0.0.1:37421"

func oauthAuthorizationRequest(method, path string, form url.Values) *http.Request {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	r := httptest.NewRequest(method, oauthTestIssuer+path, body)
	if method == http.MethodPost {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", oauthTestIssuer)
	}
	return r
}

func oauthConsentFixture(t *testing.T, handler http.Handler, params url.Values) (string, *http.Cookie) {
	t.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, oauthAuthorizationRequest(http.MethodGet, "/oauth/authorize?"+params.Encode(), nil))
	if response.Code != http.StatusOK {
		t.Fatalf("consent status=%d body=%s", response.Code, response.Body.String())
	}
	cookies := response.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != consentCookie {
		t.Fatalf("consent session cookie missing: %#v", cookies)
	}
	if response.Header().Get("Cache-Control") != "no-store" || !strings.Contains(response.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("consent response lacks browser protections: %#v", response.Header())
	}
	if !strings.Contains(response.Body.String(), params.Get("redirect_uri")) {
		t.Fatalf("consent must identify the destination receiving the code: %s", response.Body.String())
	}
	if strings.Contains(response.Body.String(), `name="client_id"`) || strings.Contains(response.Body.String(), `name="redirect_uri"`) || strings.Contains(response.Body.String(), `name="code_challenge"`) {
		t.Fatalf("consent form must not submit request parameters: %s", response.Body.String())
	}
	return hiddenInputValue(t, response.Body.String(), "csrf"), cookies[0]
}

func oauthTestParams(clientID, redirect, state, verifier string) url.Values {
	return url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {redirect},
		"state": {state}, "code_challenge": {pkceChallenge(verifier)}, "code_challenge_method": {"S256"},
		"resource": {oauthTestIssuer + "/mcp"}, "scope": {ScopeTools},
	}
}

func TestOAuthConsentRejectsBrowserTamperingAndPreservesApprovedRequest(t *testing.T) {
	authority, err := New(oauthTestIssuer, oauthTestIssuer+"/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "secure-generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authority.clients["client-a"] = client{ID: "client-a", Name: "Visible client", RedirectURIs: []string{"http://localhost:8787/a"}}
	authority.clients["client-b"] = client{ID: "client-b", Name: "Another client", RedirectURIs: []string{"http://localhost:8787/b"}}
	handler := authority.Handler(http.NotFoundHandler())
	params := oauthTestParams("client-a", "http://localhost:8787/a", "expected-state", strings.Repeat("v", 64))
	csrf, cookie := oauthConsentFixture(t, handler, params)
	valid := url.Values{"csrf": {csrf}, "decision": {"allow"}}

	tests := []struct {
		name    string
		form    url.Values
		prepare func(*http.Request)
		want    int
	}{
		{"substituted client", url.Values{"csrf": {csrf}, "decision": {"allow"}, "client_id": {"client-b"}, "redirect_uri": {"http://localhost:8787/b"}}, nil, http.StatusBadRequest},
		{"substituted PKCE", url.Values{"csrf": {csrf}, "decision": {"allow"}, "code_challenge": {pkceChallenge("attacker")}}, nil, http.StatusBadRequest},
		{"substituted state", url.Values{"csrf": {csrf}, "decision": {"allow"}, "state": {"attacker-state"}}, nil, http.StatusBadRequest},
		{"substituted scope", url.Values{"csrf": {csrf}, "decision": {"allow"}, "scope": {"mcp:other"}}, nil, http.StatusBadRequest},
		{"duplicate nonce", url.Values{"csrf": {csrf, "another"}, "decision": {"allow"}}, nil, http.StatusBadRequest},
		{"ambiguous decision", url.Values{"csrf": {csrf}, "decision": {"allow", "deny"}}, nil, http.StatusBadRequest},
		{"unknown decision", url.Values{"csrf": {csrf}, "decision": {"maybe"}}, nil, http.StatusBadRequest},
		{"oversized form", url.Values{"csrf": {csrf + strings.Repeat("x", 4096)}, "decision": {"allow"}}, nil, http.StatusBadRequest},
		{"cross-site origin", valid, func(r *http.Request) { r.Header.Set("Origin", "http://evil.example") }, http.StatusForbidden},
		{"other port origin", valid, func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:9999") }, http.StatusForbidden},
		{"null origin", valid, func(r *http.Request) { r.Header.Set("Origin", "null") }, http.StatusForbidden},
		{"missing origin and referer", valid, func(r *http.Request) { r.Header.Del("Origin") }, http.StatusForbidden},
		{"cross-site referer", valid, func(r *http.Request) {
			r.Header.Del("Origin")
			r.Header.Set("Referer", "http://evil.example/authorize")
		}, http.StatusForbidden},
		{"cross-site host", valid, func(r *http.Request) { r.Host = "evil.example" }, http.StatusBadRequest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			r := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", tc.form)
			r.AddCookie(cookie)
			if tc.prepare != nil {
				tc.prepare(r)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, r)
			if response.Code != tc.want || response.Header().Get("Location") != "" {
				t.Fatalf("status=%d location=%q body=%s", response.Code, response.Header().Get("Location"), response.Body.String())
			}
		})
	}

	noCookie := httptest.NewRecorder()
	handler.ServeHTTP(noCookie, oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", valid))
	if noCookie.Code != http.StatusForbidden {
		t.Fatalf("no-cookie decision status=%d", noCookie.Code)
	}
	otherBrowser := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", valid)
	otherBrowser.AddCookie(&http.Cookie{Name: consentCookie, Value: strings.Repeat("z", 32)})
	badSession := httptest.NewRecorder()
	handler.ServeHTTP(badSession, otherBrowser)
	if badSession.Code != http.StatusBadRequest {
		t.Fatalf("session mismatch status=%d", badSession.Code)
	}

	properRequest := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", valid)
	properRequest.AddCookie(cookie)
	proper := httptest.NewRecorder()
	handler.ServeHTTP(proper, properRequest)
	if proper.Code != http.StatusFound {
		t.Fatalf("proper decision status=%d body=%s", proper.Code, proper.Body.String())
	}
	redirect, err := url.Parse(proper.Header().Get("Location"))
	if err != nil || redirect.Host != "localhost:8787" || redirect.Path != "/a" || redirect.Query().Get("state") != "expected-state" || redirect.Query().Get("code") == "" {
		t.Fatalf("incorrect authorized redirect: %s err=%v", redirect, err)
	}
	authority.mu.Lock()
	issued, ok := authority.codes[redirect.Query().Get("code")]
	authority.mu.Unlock()
	if !ok || issued.ClientID != "client-a" || issued.Challenge != params.Get("code_challenge") || issued.RedirectURI != params.Get("redirect_uri") || issued.Scope != ScopeTools {
		t.Fatalf("authorization code did not preserve GET parameters: %#v", issued)
	}
	replay := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", valid)
	replay.AddCookie(cookie)
	replayed := httptest.NewRecorder()
	handler.ServeHTTP(replayed, replay)
	if replayed.Code != http.StatusBadRequest {
		t.Fatalf("nonce replay status=%d", replayed.Code)
	}
}

func TestOAuthConsentDenialExpirationAndSameBrowserMultiTab(t *testing.T) {
	authority, err := New(oauthTestIssuer, oauthTestIssuer+"/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authority.clients["client-a"] = client{ID: "client-a", RedirectURIs: []string{"http://localhost:8787/callback"}}
	handler := authority.Handler(http.NotFoundHandler())
	params := oauthTestParams("client-a", "http://localhost:8787/callback", "state-a", strings.Repeat("v", 64))
	first, cookie := oauthConsentFixture(t, handler, params)
	params.Set("state", "state-b")
	r := oauthAuthorizationRequest(http.MethodGet, "/oauth/authorize?"+params.Encode(), nil)
	r.AddCookie(cookie)
	secondPage := httptest.NewRecorder()
	handler.ServeHTTP(secondPage, r)
	if secondPage.Code != http.StatusOK || len(secondPage.Result().Cookies()) != 1 || secondPage.Result().Cookies()[0].Value != cookie.Value {
		t.Fatalf("second tab did not retain browser consent session: status=%d", secondPage.Code)
	}
	second := hiddenInputValue(t, secondPage.Body.String(), "csrf")

	deny := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", url.Values{"csrf": {first}, "decision": {"deny"}})
	deny.AddCookie(cookie)
	denied := httptest.NewRecorder()
	handler.ServeHTTP(denied, deny)
	destination, parseErr := url.Parse(denied.Header().Get("Location"))
	if parseErr != nil || denied.Code != http.StatusFound || destination.Query().Get("error") != "access_denied" || destination.Query().Get("code") != "" || destination.Query().Get("state") != "state-a" {
		t.Fatalf("denial status=%d redirect=%s err=%v", denied.Code, destination, parseErr)
	}
	allow := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", url.Values{"csrf": {second}, "decision": {"allow"}})
	allow.AddCookie(cookie)
	allowed := httptest.NewRecorder()
	handler.ServeHTTP(allowed, allow)
	destination, parseErr = url.Parse(allowed.Header().Get("Location"))
	if parseErr != nil || allowed.Code != http.StatusFound || destination.Query().Get("code") == "" || destination.Query().Get("state") != "state-b" {
		t.Fatalf("other tab status=%d redirect=%s err=%v", allowed.Code, destination, parseErr)
	}

	third, cookie := oauthConsentFixture(t, handler, params)
	authority.mu.Lock()
	pending := authority.consents[third]
	pending.ExpiresAt = time.Now().Add(-time.Second)
	authority.consents[third] = pending
	authority.mu.Unlock()
	expiredRequest := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", url.Values{"csrf": {third}, "decision": {"allow"}})
	expiredRequest.AddCookie(cookie)
	expired := httptest.NewRecorder()
	handler.ServeHTTP(expired, expiredRequest)
	if expired.Code != http.StatusBadRequest {
		t.Fatalf("expired consent status=%d", expired.Code)
	}
}

func TestOAuthConsentConcurrentApprovalOnlyIssuesOneCode(t *testing.T) {
	authority, err := New(oauthTestIssuer, oauthTestIssuer+"/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authority.clients["client"] = client{ID: "client", RedirectURIs: []string{"http://localhost:8787/callback"}}
	handler := authority.Handler(http.NotFoundHandler())
	csrf, cookie := oauthConsentFixture(t, handler, oauthTestParams("client", "http://localhost:8787/callback", "state", strings.Repeat("x", 64)))
	var wg sync.WaitGroup
	results := make(chan int, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", url.Values{"csrf": {csrf}, "decision": {"allow"}})
			r.AddCookie(cookie)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, r)
			results <- response.Code
		}()
	}
	wg.Wait()
	close(results)
	allowed := 0
	for status := range results {
		if status == http.StatusFound {
			allowed++
		} else if status != http.StatusBadRequest {
			t.Fatalf("unexpected concurrent approval status %d", status)
		}
	}
	authority.mu.Lock()
	issuedCodes := len(authority.codes)
	authority.mu.Unlock()
	if allowed != 1 || issuedCodes != 1 {
		t.Fatalf("concurrent approvals allowed=%d issuedCodes=%d", allowed, issuedCodes)
	}
}

func TestOAuthConsentHostAndHTTPSCookieProtection(t *testing.T) {
	issuer := "https://localhost:9443"
	authority, err := New(issuer, issuer+"/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authority.clients["client"] = client{ID: "client", RedirectURIs: []string{"http://localhost:8787/callback"}}
	params := oauthTestParams("client", "http://localhost:8787/callback", "state", strings.Repeat("v", 64))
	params.Set("resource", issuer+"/mcp")
	handler := authority.Handler(http.NotFoundHandler())
	request := httptest.NewRequest(http.MethodGet, issuer+"/oauth/authorize?"+params.Encode(), nil)
	request.Host = "attacker.example"
	badHost := httptest.NewRecorder()
	handler.ServeHTTP(badHost, request)
	if badHost.Code != http.StatusBadRequest || len(authority.consents) != 0 {
		t.Fatalf("unexpected Host accepted: status=%d consents=%d", badHost.Code, len(authority.consents))
	}
	request.Host = "localhost:9443"
	consent := httptest.NewRecorder()
	handler.ServeHTTP(consent, request)
	if consent.Code != http.StatusOK {
		t.Fatalf("HTTPS consent status=%d body=%s", consent.Code, consent.Body.String())
	}
	cookies := consent.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].Path != "/oauth/authorize" {
		t.Fatalf("HTTPS consent cookie flags: %#v", cookies)
	}
}

func TestOAuthConsentPKCEVerifierAndRequestValidation(t *testing.T) {
	authority, err := New(oauthTestIssuer, oauthTestIssuer+"/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authority.clients["client"] = client{ID: "client", RedirectURIs: []string{"http://localhost:8787/callback"}}
	handler := authority.Handler(http.NotFoundHandler())
	validVerifier := strings.Repeat("v", 64)
	params := oauthTestParams("client", "http://localhost:8787/callback", "state", validVerifier)
	for _, challenge := range []string{"", "abc", strings.Repeat("!", 43), strings.Repeat("A", 44)} {
		params.Set("code_challenge", challenge)
		r := oauthAuthorizationRequest(http.MethodGet, "/oauth/authorize?"+params.Encode(), nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("accepted invalid challenge %q: %d", challenge, response.Code)
		}
	}
	params.Set("code_challenge", pkceChallenge(validVerifier))
	csrf, cookie := oauthConsentFixture(t, handler, params)
	r := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", url.Values{"csrf": {csrf}, "decision": {"allow"}})
	r.Header.Del("Origin")
	r.Header.Set("Referer", oauthTestIssuer+"/oauth/authorize?client_id=client")
	r.AddCookie(cookie)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	if response.Code != http.StatusFound {
		t.Fatalf("valid referer fallback status=%d", response.Code)
	}
	redirect, err := url.Parse(response.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := redirect.Query().Get("code")
	if code == "" {
		t.Fatal("approval did not issue a code")
	}
	for _, verifier := range []string{"short", strings.Repeat("x", 129), strings.Repeat("!", 64), "contains a space" + strings.Repeat("x", 40)} {
		if validPKCEVerifier(verifier) {
			t.Fatalf("invalid verifier unexpectedly accepted: %q", verifier)
		}
	}
	if !validPKCEVerifier(validVerifier) || !validPKCEVerifier(strings.Repeat("w", 64)) || !validPKCEVerifier("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij-._~") {
		t.Fatal("valid RFC 7636 verifiers rejected")
	}
	wrongToken := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {"client"}, "redirect_uri": {"http://localhost:8787/callback"}, "resource": {oauthTestIssuer + "/mcp"}, "code_verifier": {"short"}}
	response = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/oauth/token", strings.NewReader(wrongToken.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	handler.ServeHTTP(response, req)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("short verifier was accepted: %d", response.Code)
	}
}

func TestOAuthAuthorizationCodePKCEAndRotation(t *testing.T) {
	cfg := Config{Enabled: true, TokenHash: "generation-1"}
	authority, err := New("http://127.0.0.1:37421", "http://127.0.0.1:37421/mcp", func() (Config, error) { return cfg, nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	called := false
	handler := authority.Handler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { called = true; w.WriteHeader(http.StatusNoContent) }))

	metadata := httptest.NewRecorder()
	handler.ServeHTTP(metadata, httptest.NewRequest(http.MethodGet, "/.well-known/oauth-protected-resource/mcp", nil))
	if metadata.Code != http.StatusOK || !strings.Contains(metadata.Body.String(), `"resource":"http://127.0.0.1:37421/mcp"`) {
		t.Fatalf("protected resource metadata status=%d body=%s", metadata.Code, metadata.Body.String())
	}

	registration := httptest.NewRecorder()
	registrationBody := `{"client_name":"Cursor","redirect_uris":["http://localhost:8787/callback"],"token_endpoint_auth_method":"none"}`
	handler.ServeHTTP(registration, httptest.NewRequest(http.MethodPost, "/oauth/register", strings.NewReader(registrationBody)))
	if registration.Code != http.StatusCreated {
		t.Fatalf("registration status=%d body=%s", registration.Code, registration.Body.String())
	}
	var registered registrationResponse
	if err := json.Unmarshal(registration.Body.Bytes(), &registered); err != nil {
		t.Fatal(err)
	}
	if registered.ClientID == "" {
		t.Fatal("registration returned empty client id")
	}

	verifier := strings.Repeat("v", 64)
	state := "cursor-state"
	params := url.Values{
		"response_type":         {"code"},
		"client_id":             {registered.ClientID},
		"redirect_uri":          {"http://localhost:8787/callback"},
		"state":                 {state},
		"code_challenge":        {pkceChallenge(verifier)},
		"code_challenge_method": {"S256"},
		"resource":              {"http://127.0.0.1:37421/mcp"},
		"scope":                 {ScopeTools},
	}
	consent := httptest.NewRecorder()
	consentRequest := oauthAuthorizationRequest(http.MethodGet, "/oauth/authorize?"+params.Encode(), nil)
	handler.ServeHTTP(consent, consentRequest)
	if consent.Code != http.StatusOK || !strings.Contains(consent.Body.String(), "Authorize CodeMCP") {
		t.Fatalf("consent status=%d body=%s", consent.Code, consent.Body.String())
	}
	csrf := hiddenInputValue(t, consent.Body.String(), "csrf")
	session := consent.Result().Cookies()
	if len(session) != 1 || session[0].Name != consentCookie || !session[0].HttpOnly || session[0].SameSite != http.SameSiteLaxMode {
		t.Fatalf("invalid session cookie: %#v", session)
	}
	form := url.Values{"csrf": {csrf}, "decision": {"allow"}}
	approvalRequest := oauthAuthorizationRequest(http.MethodPost, "/oauth/authorize", form)
	approvalRequest.AddCookie(session[0])
	approval := httptest.NewRecorder()
	handler.ServeHTTP(approval, approvalRequest)
	if approval.Code != http.StatusFound {
		t.Fatalf("approval status=%d body=%s", approval.Code, approval.Body.String())
	}
	redirect, err := url.Parse(approval.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := redirect.Query().Get("code")
	if code == "" || redirect.Query().Get("state") != state || redirect.Query().Get("iss") != "http://127.0.0.1:37421" {
		t.Fatalf("authorization redirect=%s", redirect.String())
	}

	tokenForm := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {registered.ClientID}, "redirect_uri": {"http://localhost:8787/callback"}, "code_verifier": {verifier}, "resource": {"http://127.0.0.1:37421/mcp"}}
	tokenRequest := httptest.NewRequest(http.MethodPost, "/oauth/token", strings.NewReader(tokenForm.Encode()))
	tokenRequest.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokenResponse := httptest.NewRecorder()
	handler.ServeHTTP(tokenResponse, tokenRequest)
	if tokenResponse.Code != http.StatusOK {
		t.Fatalf("token status=%d body=%s", tokenResponse.Code, tokenResponse.Body.String())
	}
	var tokens map[string]any
	if err := json.Unmarshal(tokenResponse.Body.Bytes(), &tokens); err != nil {
		t.Fatal(err)
	}
	access, _ := tokens["access_token"].(string)
	if access == "" {
		t.Fatalf("tokens=%#v", tokens)
	}

	protectedRequest := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	protectedRequest.Header.Set("Authorization", "Bearer "+access)
	protectedResponse := httptest.NewRecorder()
	handler.ServeHTTP(protectedResponse, protectedRequest)
	if protectedResponse.Code != http.StatusNoContent || !called {
		t.Fatalf("protected status=%d body=%s called=%t", protectedResponse.Code, protectedResponse.Body.String(), called)
	}

	replayRequest := httptest.NewRequest(http.MethodPost, "/oauth/token", strings.NewReader(tokenForm.Encode()))
	replayRequest.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	replay := httptest.NewRecorder()
	handler.ServeHTTP(replay, replayRequest)
	if replay.Code != http.StatusBadRequest {
		t.Fatalf("authorization code replay status=%d body=%s", replay.Code, replay.Body.String())
	}

	cfg.TokenHash = "generation-2"
	rotatedRequest := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	rotatedRequest.Header.Set("Authorization", "Bearer "+access)
	rotated := httptest.NewRecorder()
	handler.ServeHTTP(rotated, rotatedRequest)
	if rotated.Code != http.StatusUnauthorized {
		t.Fatalf("rotated token status=%d body=%s", rotated.Code, rotated.Body.String())
	}
}

func hiddenInputValue(t *testing.T, body, name string) string {
	t.Helper()
	marker := `name="` + name + `" value="`
	start := strings.Index(body, marker)
	if start < 0 {
		t.Fatalf("hidden input %q missing from %q", name, body)
	}
	start += len(marker)
	end := strings.Index(body[start:], `"`)
	if end < 0 {
		t.Fatalf("hidden input %q has no closing quote", name)
	}
	return body[start : start+end]
}

func TestOAuthRejectsWrongPKCEAndSupportsLegacyBearerWhenEnabled(t *testing.T) {
	cfg := Config{Enabled: true, LegacyBearer: true, TokenHash: "legacy-hash"}
	authority, err := New("http://127.0.0.1:37421", "http://127.0.0.1:37421/mcp", func() (Config, error) { return cfg, nil }, func(token, encoded string) bool { return token == "legacy-token" && encoded == "legacy-hash" })
	if err != nil {
		t.Fatal(err)
	}
	handler := authority.Handler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	legacy := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	request.Header.Set("Authorization", "Bearer legacy-token")
	handler.ServeHTTP(legacy, request)
	if legacy.Code != http.StatusNoContent {
		body, _ := io.ReadAll(legacy.Result().Body)
		t.Fatalf("legacy status=%d body=%s", legacy.Code, body)
	}
	cfg.LegacyBearer = false
	rejected := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/mcp", nil)
	request.Header.Set("Authorization", "Bearer legacy-token")
	handler.ServeHTTP(rejected, request)
	if rejected.Code != http.StatusUnauthorized {
		t.Fatalf("disabled legacy bearer status=%d body=%s", rejected.Code, rejected.Body.String())
	}
}

func TestOAuthRejectsUnsafeRedirectAndWrongResource(t *testing.T) {
	authority, err := New("http://127.0.0.1:37421", "http://127.0.0.1:37421/mcp", func() (Config, error) { return Config{Enabled: true, TokenHash: "generation"}, nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	handler := authority.Handler(http.NotFoundHandler())
	for _, body := range []string{
		`{"client_name":"bad","redirect_uris":["http://example.com/callback"],"token_endpoint_auth_method":"none"}`,
		`{"client_name":"bad","redirect_uris":["file:///tmp/callback"],"token_endpoint_auth_method":"none"}`,
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/oauth/register", strings.NewReader(body)))
		if response.Code != http.StatusBadRequest {
			t.Fatalf("unsafe redirect accepted body=%s status=%d response=%s", body, response.Code, response.Body.String())
		}
	}
}

func TestOAuthMetadataAdvertisesClientIDMetadataDocuments(t *testing.T) {
	authority, err := New("https://auth.example.test", "https://mcp.example.test/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	authority.Handler(http.NotFoundHandler()).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/.well-known/oauth-authorization-server", nil))
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"client_id_metadata_document_supported":true`) {
		t.Fatalf("metadata status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestOAuthChallengePointsAtProtectedResourceMetadata(t *testing.T) {
	authority, err := New("https://auth.example.test", "https://mcp.example.test/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := `Bearer resource_metadata="https://auth.example.test/.well-known/oauth-protected-resource/mcp"`
	if got := authority.Challenge(); got != want {
		t.Fatalf("challenge=%q want=%q", got, want)
	}
}

func TestOAuthUnauthorizedResponseAdvertisesProtectedResourceChallenge(t *testing.T) {
	authority, err := New("https://auth.example.test", "https://mcp.example.test/mcp", func() (Config, error) {
		return Config{Enabled: true, TokenHash: "generation"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	authority.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("unauthenticated request reached MCP handler")
	})).ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/mcp", nil))
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if got, want := recorder.Header().Get("WWW-Authenticate"), authority.Challenge(); got != want {
		t.Fatalf("WWW-Authenticate=%q want=%q", got, want)
	}
}
