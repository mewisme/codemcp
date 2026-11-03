package cli

import (
	"testing"

	cftunnel "go.mewis.me/cf-tunnel"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

func TestSafeCloudflareURL(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"https://example.trycloudflare.com", "https://example.trycloudflare.com/mcp"},
		{"https://example.trycloudflare.com/path?token=secret#fragment", "https://example.trycloudflare.com/mcp"},
		{"https://user:secret@example.com", ""},
		{"http://example.com", ""},
		{"", ""},
	} {
		if got := safeCloudflareURL(tc.raw); got != tc.want {
			t.Errorf("safeCloudflareURL(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestCloudflareStatusFields(t *testing.T) {
	status := runtimecontrol.RuntimeStatus{CloudflareQuickURL: "https://example.trycloudflare.com/mcp", CloudflareManagedID: "connector-id"}
	fields := cloudflareStatusFields(status)
	if len(fields) != 3 || fields[0].Value != status.CloudflareQuickURL || fields[1].Value != status.CloudflareManagedID || fields[2].Value != managedRouteDescription("") {
		t.Fatalf("unexpected Cloudflare status fields: %+v", fields)
	}
	status.CloudflareManagedRouteState = "awaiting_dashboard_config"
	if got := cloudflareStatusFields(status); len(got) != 3 || got[2].Value != "waiting for Dashboard ingress configuration" {
		t.Fatalf("unexpected pending Dashboard route status: %+v", got)
	}
	if len(cloudflareStatusFields(runtimecontrol.RuntimeStatus{})) != 0 {
		t.Fatal("inactive Cloudflare references should not be presented")
	}
}

func TestCloudflareEndpointsDisappearOnShutdown(t *testing.T) {
	ingress := &cloudflareIngress{
		cancel:       func() {},
		quickReady:   true,
		managedReady: true,
		urls:         []string{"https://example.trycloudflare.com/mcp"},
		ids:          []string{"connector-id"},
		managedTunnel: &fakeCloudflareTunnel{
			configured: true,
			routes:     cftunnel.RouteConfig{Routes: []cftunnel.Route{{Hostname: "managed.example.com", Service: "http://127.0.0.1:5555"}}},
		},
	}
	quick, managed, managedURL := ingress.endpoints()
	if quick == "" || managed != "connector-id" || managedURL == "" {
		t.Fatalf("expected active references: %q %q %q", quick, managed, managedURL)
	}
	ingress.Shutdown()
	quick, managed, managedURL = ingress.endpoints()
	if quick != "" || managed != "" || managedURL != "" {
		t.Fatalf("shutdown retained references: %q %q %q", quick, managed, managedURL)
	}
}

func TestManagedMCPURLSelectsDashboardRoute(t *testing.T) {
	for _, tc := range []struct {
		name   string
		routes []cftunnel.Route
		want   string
	}{
		{"one MCP hostname", []cftunnel.Route{{Hostname: "mcp.example.com", Service: "http://127.0.0.1:5555"}}, "https://mcp.example.com/mcp"},
		{"path-targeted MCP hostname", []cftunnel.Route{{Hostname: "health.example.com", Path: "^/health$", Service: "http://127.0.0.1:5555"}, {Hostname: "mcp.example.com", Path: "^/mcp(?:/.*)?$", Service: "https://localhost:5555"}}, "https://mcp.example.com/mcp"},
		{"first eligible route", []cftunnel.Route{{Hostname: "first.example.com", Service: "https://localhost:5555"}, {Hostname: "second.example.com", Service: "http://localhost:5555"}}, "https://first.example.com/mcp"},
		{"only status fallback", []cftunnel.Route{{Service: "http_status:404"}}, ""},
		{"unsafe hostnames", []cftunnel.Route{{Hostname: "*.example.com", Service: "http://localhost:5555"}, {Hostname: "user:pass@example.com", Service: "http://localhost:5555"}, {Hostname: "localhost", Service: "http://localhost:5555"}}, ""},
		{"bad path expression", []cftunnel.Route{{Hostname: "mcp.example.com", Path: "[", Service: "http://localhost:5555"}}, ""},
		{"no HTTP service", []cftunnel.Route{{Hostname: "mcp.example.com", Service: "tcp://localhost:5555"}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := managedMCPURL(cftunnel.RouteConfig{Routes: tc.routes}); got != tc.want {
				t.Fatalf("managed URL=%q, want=%q", got, tc.want)
			}
		})
	}
}

func TestManagedMCPURLReflectsRemoteDashboardUpdates(t *testing.T) {
	connector := &fakeCloudflareTunnel{id: "managed-connector"}
	ingress := &cloudflareIngress{cancel: func() {}, managedReady: true, ids: []string{"managed-connector"}, managedTunnel: connector}
	if got := ingress.managedRouteState(); got != "awaiting_dashboard_config" {
		t.Fatalf("initial managed route state=%q", got)
	}
	if _, id, got := ingress.endpoints(); id != "managed-connector" || got != "" {
		t.Fatalf("unconfigured connector advertised URL=%q ID=%q", got, id)
	}
	connector.configured = true
	connector.routes = cftunnel.RouteConfig{Version: 1, Routes: []cftunnel.Route{{Hostname: "first.example.com", Service: "http://127.0.0.1:5555"}}}
	if got := ingress.managedRouteState(); got != "ready" {
		t.Fatalf("configured managed route state=%q", got)
	}
	if _, _, got := ingress.endpoints(); got != "https://first.example.com/mcp" {
		t.Fatalf("initial dashboard URL=%q", got)
	}
	connector.routes = cftunnel.RouteConfig{Version: 2, Routes: []cftunnel.Route{{Hostname: "second.example.com", Service: "http://127.0.0.1:5555"}}}
	if _, _, got := ingress.endpoints(); got != "https://second.example.com/mcp" {
		t.Fatalf("updated dashboard URL=%q", got)
	}
	connector.routes = cftunnel.RouteConfig{Version: 3, Routes: []cftunnel.Route{{Service: "http_status:404"}}}
	if got := ingress.managedRouteState(); got != "no_matching_mcp_route" {
		t.Fatalf("missing managed MCP route state=%q", got)
	}
	if _, id, got := ingress.endpoints(); id != "managed-connector" || got != "" {
		t.Fatalf("removed dashboard route still advertised URL=%q ID=%q", got, id)
	}
	ingress.Shutdown()
	if got := ingress.managedRouteState(); got != "" {
		t.Fatalf("stopped managed route state=%q", got)
	}
	if _, id, got := ingress.endpoints(); id != "" || got != "" {
		t.Fatalf("stopped connector still advertised URL=%q ID=%q", got, id)
	}
}
