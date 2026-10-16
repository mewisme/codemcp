package tunnel

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	tunnelclient "github.com/openai/tunnel-client"
)

// The embedded tunnel-client SDK exposes only PollTimeout, not its separate
// InitialPollTimeout. This private loopback adapter shortens the *requested
// server wait* of the initial poll while leaving the SDK's 30s HTTP deadline,
// retry policy, MCP command delivery, and subsequent long polls untouched.
//
// The loopback listener requires an unpredictable per-generation bearer
// header. It is never forwarded to the upstream control plane.
const (
	initialPollWait       = 2 * time.Second
	initialPollProxyToken = "X-Codemcp-Initial-Poll-Token"
)

type initialPollProxy struct {
	server    *http.Server
	listener  net.Listener
	transport *http.Transport
	token     string
	ready     atomic.Bool
}

func newInitialPollProxy(base string) (*initialPollProxy, error) {
	if base == "" {
		base = tunnelclient.DefaultControlPlaneBaseURL
	}
	upstream, err := url.Parse(base)
	if err != nil {
		return nil, fmt.Errorf("parse tunnel control-plane URL: %w", err)
	}
	if upstream.Host == "" || (upstream.Scheme != "https" && !(upstream.Scheme == "http" && isLoopbackHost(upstream.Hostname()))) || upstream.User != nil {
		return nil, errors.New("tunnel control-plane proxy requires HTTPS or a loopback HTTP URL")
	}

	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, fmt.Errorf("generate tunnel proxy credential: %w", err)
	}
	p := &initialPollProxy{token: hex.EncodeToString(secret[:])}
	p.transport = http.DefaultTransport.(*http.Transport).Clone()
	proxy := &httputil.ReverseProxy{
		Transport: p.transport,
		Rewrite: func(req *httputil.ProxyRequest) {
			req.Out.URL.Scheme = upstream.Scheme
			req.Out.URL.Host = upstream.Host
			req.Out.Host = upstream.Host
			req.Out.Header.Del(initialPollProxyToken)

			// Only the SDK's poll endpoint needs a shorter initial wait.
			// The same authenticated SDK request and HTTP response are
			// forwarded unchanged in every other respect.
			if !p.ready.Load() && isTunnelPoll(req.In) {
				query := req.Out.URL.Query()
				if wait, err := time.ParseDuration(query.Get("timeout_ms") + "ms"); err == nil && wait > initialPollWait {
					query.Set("timeout_ms", "2000")
					req.Out.URL.RawQuery = query.Encode()
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if isTunnelPoll(resp.Request) && (resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNoContent) {
				p.ready.Store(true)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			// Never log proxy errors containing control-plane endpoint or
			// authentication details. The SDK receives an ordinary retryable 502.
			http.Error(w, "tunnel control plane unavailable", http.StatusBadGateway)
		},
	}
	handler := http.HandlerFunc(func(rw http.ResponseWriter, req *http.Request) {
		value := req.Header.Get(initialPollProxyToken)
		if len(value) != len(p.token) || subtle.ConstantTimeCompare([]byte(value), []byte(p.token)) != 1 {
			http.Error(rw, "unauthorized", http.StatusUnauthorized)
			return
		}
		proxy.ServeHTTP(rw, req)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		p.transport.CloseIdleConnections()
		return nil, fmt.Errorf("listen for tunnel initial-poll adapter: %w", err)
	}
	p.listener = listener
	p.server = &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = p.server.Serve(listener) }()
	return p, nil
}

func isTunnelPoll(req *http.Request) bool {
	if req == nil || req.URL == nil || req.Method != http.MethodGet {
		return false
	}
	path := req.URL.EscapedPath()
	return strings.Contains(path, "/v1/tunnels/") && strings.HasSuffix(path, "/poll")
}

func (p *initialPollProxy) URL() string {
	return "http://" + p.listener.Addr().String()
}

func (p *initialPollProxy) Close() {
	if p == nil {
		return
	}
	_ = p.server.Close()
	p.transport.CloseIdleConnections()
}

type initialPollBackend struct {
	backend
	proxy *initialPollProxy
}

func (b *initialPollBackend) Start(ctx context.Context) error {
	if err := b.backend.Start(ctx); err != nil {
		b.proxy.Close()
		return err
	}
	return nil
}

func (b *initialPollBackend) Stop(ctx context.Context) error {
	err := b.backend.Stop(ctx)
	b.proxy.Close()
	return err
}
