package config

import (
	"strings"
	"testing"
)

func TestRuntimeFingerprintTracksCredentialRotationsWithoutExposingValues(t *testing.T) {
	base := Default()
	baseline, err := RuntimeFingerprint(base)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name string
		set  func(*Config, string)
	}{
		{"mcp token hash", func(cfg *Config, value string) { cfg.HTTP.MCP.Auth.TokenHash = value }},
		{"tunnel runtime key", func(cfg *Config, value string) { cfg.Tunnel.APIKey = value }},
		{"tunnel admin key", func(cfg *Config, value string) { cfg.Tunnel.Admin.Key = value }},
	} {
		t.Run(test.name, func(t *testing.T) {
			const first = "credential-first-unique-test-value"
			const rotated = "credential-rotated-unique-test-value"
			cfg := base
			test.set(&cfg, first)
			fingerprint, err := RuntimeFingerprint(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if fingerprint == baseline || strings.Contains(fingerprint, first) {
				t.Fatal("credential addition did not change fingerprint safely")
			}
			test.set(&cfg, rotated)
			changed, err := RuntimeFingerprint(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if changed == fingerprint || strings.Contains(changed, rotated) {
				t.Fatal("credential rotation did not change fingerprint safely")
			}
			test.set(&cfg, "  "+rotated+"  ")
			normalized, err := RuntimeFingerprint(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if normalized != changed {
				t.Fatal("equivalent normalized credential changed fingerprint")
			}
		})
	}
	changed := base
	changed.HTTP.MCP.Port++
	different, err := RuntimeFingerprint(changed)
	if err != nil {
		t.Fatal(err)
	}
	if different == baseline {
		t.Fatal("non-credential config mutation did not alter fingerprint")
	}
}
