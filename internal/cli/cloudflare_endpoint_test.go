package cli

import (
	"testing"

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
	if len(fields) != 2 || fields[0].Value != status.CloudflareQuickURL || fields[1].Value != status.CloudflareManagedID {
		t.Fatalf("unexpected Cloudflare status fields: %+v", fields)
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
		managedURL:   "https://managed.example.com/mcp",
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
