package capability

import "testing"

func TestDualCLIRoutesPreserveCanonicalOperationContracts(t *testing.T) {
	for _, tc := range []struct {
		canonical string
		alias     string
	}{
		{canonical: "up", alias: "runtime up"},
		{canonical: "down", alias: "runtime down"},
		{canonical: "restart", alias: "runtime restart"},
		{canonical: "status", alias: "runtime status"},
		{canonical: "logs follow", alias: "runtime logs follow"},
		{canonical: "network endpoints", alias: "transport http endpoints"},
		{canonical: "network endpoints", alias: "transport cloudflare status"},
		{canonical: "tunnel disable", alias: "transport openai disable"},
		{canonical: "tunnel delete", alias: "transport openai delete"},
		{canonical: "mcp http", alias: "transport http serve"},
		{canonical: "http mcp disable", alias: "transport http disable"},
		{canonical: "auth mcp create", alias: "transport http auth rotate"},
		{canonical: "auth mcp disable", alias: "transport http auth disable"},
		{canonical: "auth cloudflare create", alias: "transport cloudflare auth rotate"},
		{canonical: "auth cloudflare disable", alias: "transport cloudflare auth disable"},
		{canonical: "http exposure mode", alias: "transport http exposure mode"},
		{canonical: "http security insecure deny", alias: "transport http security insecure deny"},
		{canonical: "config set", alias: "transport cloudflare quick disable"},
		{canonical: "config set", alias: "transport cloudflare managed token env"},
	} {
		t.Run(tc.alias, func(t *testing.T) {
			want, ok := ForPath(tc.canonical)
			if !ok {
				t.Fatalf("canonical path %q not registered", tc.canonical)
			}
			got, ok := ForPath(tc.alias)
			if !ok || got != want {
				t.Fatalf("alias %q maps to %q,%t; canonical %q maps to %q", tc.alias, got, ok, tc.canonical, want)
			}
		})
	}
	for _, invalid := range []string{
		"config export", "config import", "transport openai arbitrary",
		"transport http auth remove", "transport cloudflare quick delete",
		"transport cloudflare managed rotate", "transport cloudflare auth override",
	} {
		if id, ok := ForPath(invalid); ok {
			t.Fatalf("unregistered path %q resolved to %s", invalid, id)
		}
	}
	for _, spec := range All() {
		if spec.ID == ID("config.export") || spec.ID == ID("config.import") {
			t.Fatalf("removed configuration bundle operation still registered: %s", spec.ID)
		}
	}
}
