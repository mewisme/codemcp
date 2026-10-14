package outboundpolicy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestValidateURLRejectsMetadataAndPrivateByDefault(t *testing.T) {
	ctx := context.Background()
	for _, raw := range []string{
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/mcp",
		"https://192.168.1.1/mcp",
		"https://172.16.0.1/mcp",
		"http://example.com/mcp",
		"https://127.0.0.1/mcp",
		"http://127.0.0.1/mcp",
		"https://user:pass@example.com/mcp",
	} {
		if err := ValidateURL(ctx, raw, Options{}); err == nil {
			t.Fatalf("expected rejection for %s", raw)
		}
	}
}

func TestValidateURLAllowPrivatePermitsLoopback(t *testing.T) {
	ctx := context.Background()
	if err := ValidateURL(ctx, "http://127.0.0.1:9/mcp", Options{AllowPrivate: true}); err != nil {
		t.Fatalf("loopback with allow_private: %v", err)
	}
	if err := ValidateURL(ctx, "https://10.0.0.1/mcp", Options{AllowPrivate: true}); err != nil {
		t.Fatalf("private HTTPS with allow_private: %v", err)
	}
	if err := ValidateURL(ctx, "http://10.0.0.1/mcp", Options{AllowPrivate: true}); err == nil {
		t.Fatal("http to non-loopback private should still be rejected")
	}
}

func TestHTTPClientRejectsRedirectToPrivateHTTP(t *testing.T) {
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://10.0.0.1/mcp", http.StatusFound)
	}))
	defer source.Close()

	client := NewHTTPClient(Options{AllowPrivate: true})
	request, err := http.NewRequest(http.MethodGet, source.URL+"/start", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Do(request)
	if response != nil {
		_ = response.Body.Close()
	}
	if err == nil {
		t.Fatal("expected redirect to private http host to be rejected")
	}
}

func TestIsPublicIP(t *testing.T) {
	if !IsPublicIP(net.ParseIP("8.8.8.8")) {
		t.Fatal("8.8.8.8 should be public")
	}
	if IsPublicIP(net.ParseIP("169.254.169.254")) {
		t.Fatal("metadata IP should not be public")
	}
	if IsPublicIP(net.ParseIP("10.0.0.1")) {
		t.Fatal("RFC1918 should not be public")
	}
}

func TestDialValidatedPinsResolvedPublicIP(t *testing.T) {
	var lookups atomic.Int32
	opts := Options{LookupIPAddr: func(_ context.Context, _ string) ([]net.IPAddr, error) {
		if lookups.Add(1) != 1 {
			return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
		}
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}}
	sentinel := errors.New("dial stub")
	var dialAddress string
	_, err := dialValidated(context.Background(), "tcp", "rebind.example:443", opts,
		func(_ context.Context, _, address string) (net.Conn, error) {
			dialAddress = address
			return nil, sentinel
		})
	if !errors.Is(err, sentinel) || dialAddress != "8.8.8.8:443" || lookups.Load() != 1 {
		t.Fatalf("pinning failure: err=%v address=%q lookups=%d", err, dialAddress, lookups.Load())
	}
}

func TestDialValidatedRejectsPrivateResolutionWithoutConnection(t *testing.T) {
	for _, addresses := range [][]net.IPAddr{
		{{IP: net.ParseIP("127.0.0.1")}},
		{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("169.254.169.254")}},
		{{IP: net.ParseIP("10.0.0.1")}},
		{{IP: net.ParseIP("::1")}},
	} {
		dialCount := 0
		_, err := dialValidated(context.Background(), "tcp", "untrusted.example:443", Options{
			LookupIPAddr: func(context.Context, string) ([]net.IPAddr, error) { return addresses, nil },
		}, func(context.Context, string, string) (net.Conn, error) {
			dialCount++
			return nil, errors.New("unexpected dial")
		})
		if err == nil || !strings.Contains(err.Error(), "refusing dial") || dialCount != 0 {
			t.Fatalf("invalid addresses=%v err=%v dialCount=%d", addresses, err, dialCount)
		}
	}
}

func TestDialValidatedTrustedOriginAndPrivateOption(t *testing.T) {
	for _, tc := range []struct {
		name string
		opts Options
		want string
	}{
		{"trusted localhost", Options{TrustedOrigins: []string{"http://localhost:7123"}}, "127.0.0.1:7123"},
		{"private allowed", Options{AllowPrivate: true}, "127.0.0.1:7123"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.opts.LookupIPAddr = func(context.Context, string) ([]net.IPAddr, error) {
				return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
			}
			var dialAddress string
			_, err := dialValidated(context.Background(), "tcp", "localhost:7123", tc.opts, func(_ context.Context, _, address string) (net.Conn, error) {
				dialAddress = address
				return nil, errors.New("dial stub")
			})
			if err == nil || dialAddress != tc.want {
				t.Fatalf("allow private dial did not pin address: %q err=%v", dialAddress, err)
			}
		})
	}
	_, _, err := resolveDialIPs(context.Background(), "localhost:7124", Options{
		TrustedOrigins: []string{"http://localhost:7123"},
		LookupIPAddr: func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
		},
	})
	if err == nil {
		t.Fatal("trusted origin erroneously permitted another port")
	}
	if err := ValidateURL(context.Background(), "https://127.0.0.1:7123/metadata", Options{
		TrustedOrigins: []string{"http://127.0.0.1:7123"},
	}); err == nil {
		t.Fatal("matching host and port with a different scheme must not inherit trusted origin status")
	}
}

func TestHTTPClientRejectsDNSRebindingAfterURLPreflight(t *testing.T) {
	var lookups atomic.Int32
	client := NewHTTPClient(Options{LookupIPAddr: func(context.Context, string) ([]net.IPAddr, error) {
		if lookups.Add(1) == 1 {
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		}
		return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
	}})
	request, err := http.NewRequest(http.MethodGet, "https://example.invalid/sensitive", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Do(request)
	if response != nil {
		_ = response.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "refusing dial") || lookups.Load() != 2 {
		t.Fatalf("rebind not caught: %v lookups=%d", err, lookups.Load())
	}
}

func TestHTTPClientForbidsAmbientProxiesAndInsecureInitialRequests(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:3128")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:3128")
	client := NewHTTPClient(Options{})
	policy, ok := client.Transport.(validatingTransport)
	if !ok {
		t.Fatalf("unexpected client transport: %T", client.Transport)
	}
	base, ok := policy.base.(*http.Transport)
	if !ok || base.Proxy != nil {
		t.Fatal("protected client must never route through implicit environment proxy")
	}
	resp, err := client.Get("http://example.invalid/resource")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "must use HTTPS") {
		t.Fatalf("initial insecure request was allowed: %v", err)
	}
}

func TestHTTPClientPreservesExplicitLocalAndTrustedOAuthOrigins(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	for _, opts := range []Options{
		{AllowPrivate: true},
		{TrustedOrigins: []string{server.URL}},
	} {
		client := NewHTTPClient(opts)
		resp, err := client.Get(server.URL)
		if err != nil {
			t.Fatalf("explicitly trusted localhost refused: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("local status=%d", resp.StatusCode)
		}
	}
}
