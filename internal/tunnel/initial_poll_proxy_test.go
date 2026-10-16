package tunnel

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestInitialPollProxyShortensOnlyPollsUntilFirstSuccess(t *testing.T) {
	type call struct {
		path   string
		wait   string
		secret string
		auth   string
	}
	var mu sync.Mutex
	var received []call
	failFirst := true
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		received = append(received, call{
			path: r.URL.Path, wait: r.URL.Query().Get("timeout_ms"),
			secret: r.Header.Get(initialPollProxyToken), auth: r.Header.Get("Authorization"),
		})
		shouldFail := strings.HasSuffix(r.URL.Path, "/poll") && failFirst
		if shouldFail {
			failFirst = false
		}
		mu.Unlock()
		if shouldFail {
			http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/poll") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("metadata"))
	}))
	defer upstream.Close()
	p, err := newInitialPollProxy(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	// Access to the loopback adapter requires the unguessable generation token.
	res, err := http.Get(p.URL() + "/v1/tunnels/tunnel_test/poll?timeout_ms=30000")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous status = %d", res.StatusCode)
	}

	request := func(path string) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, p.URL()+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(initialPollProxyToken, p.token)
		req.Header.Set("Authorization", "Bearer sdk-test-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	metadata := request("/v1/tunnels/tunnel_test/metadata")
	if metadata.StatusCode != http.StatusOK {
		t.Fatalf("metadata status = %d", metadata.StatusCode)
	}
	for i, want := range []int{http.StatusServiceUnavailable, http.StatusNoContent, http.StatusNoContent} {
		res := request("/v1/tunnels/tunnel_test/poll?timeout_ms=30000&limit=1")
		if res.StatusCode != want {
			t.Fatalf("poll %d status = %d, want %d", i, res.StatusCode, want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(received) != 4 {
		t.Fatalf("upstream received %d requests, want 4", len(received))
	}
	for i, want := range []string{"", "2000", "2000", "30000"} {
		if got := received[i].wait; got != want {
			t.Fatalf("request %d timeout = %q, want %q", i, got, want)
		}
		if received[i].secret != "" {
			t.Fatalf("credential leaked upstream on request %d", i)
		}
		if received[i].auth != "Bearer sdk-test-token" {
			t.Fatalf("SDK authorization not forwarded on request %d", i)
		}
	}
}

func TestEmbeddedOpenAIBackendInitialPollReadyWithoutWaitAndContinuesLongPolling(t *testing.T) {
	id := "tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	waits := make(chan string, 10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/poll") {
			waits <- r.URL.Query().Get("timeout_ms")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "{}")
	}))
	defer upstream.Close()
	_, transport := sdkmcp.NewInMemoryTransports()
	b, err := newOpenAIBackend(Config{Enabled: true, ID: id, APIKey: "secret", ControlPlaneBaseURL: upstream.URL}, transport, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := b.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() {
		stopCtx, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		if err := b.Stop(stopCtx); err != nil {
			t.Errorf("stop embedded backend: %v", err)
		}
	}()
	readyCtx, readyCancel := context.WithTimeout(ctx, 5*time.Second)
	defer readyCancel()
	if err := b.WaitUntilReady(readyCtx); err != nil {
		t.Fatalf("SDK was not ready after initial short poll: %v", err)
	}
	for i, want := range []string{"2000", "30000"} {
		select {
		case got := <-waits:
			if got != want {
				t.Fatalf("poll %d wait = %s, want %s", i, got, want)
			}
		case <-ctx.Done():
			t.Fatalf("poll %d not received: %v", i, ctx.Err())
		}
	}
}

func TestInitialPollProxyPreservesShorterWait(t *testing.T) {
	var got string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.URL.Query().Get("timeout_ms")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	p, err := newInitialPollProxy(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	req, _ := http.NewRequest(http.MethodGet, p.URL()+"/v1/tunnels/tunnel_test/poll?timeout_ms=1000", nil)
	req.Header.Set(initialPollProxyToken, p.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if got != "1000" {
		t.Fatalf("shorter poll wait was increased to %s", got)
	}
}

func TestInitialPollProxyRejectsInsecureRemoteUpstream(t *testing.T) {
	for _, addr := range []string{"http://api.example.com", "ftp://localhost:80", "https://user:password@example.com"} {
		if proxy, err := newInitialPollProxy(addr); err == nil {
			proxy.Close()
			t.Errorf("accepted invalid upstream URL %q", addr)
		}
	}
}

func TestInitialPollProxyCloseStopsListener(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer upstream.Close()
	p, err := newInitialPollProxy(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	endpoint, err := url.Parse(p.URL())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := strconv.Atoi(endpoint.Port()); err != nil {
		t.Fatal(err)
	}
	p.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, p.URL()+"/v1/tunnels/tunnel_test/poll", nil)
	req.Header.Set(initialPollProxyToken, p.token)
	if resp, err := http.DefaultClient.Do(req); err == nil {
		_ = resp.Body.Close()
		t.Fatalf("listener remained accessible after Close (status %d)", resp.StatusCode)
	}
}
