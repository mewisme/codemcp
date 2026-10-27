//go:build linux

package worker

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"
)

func TestLinuxHelperWorkerServiceAcceptsSeparatePathsBeforeProvisioning(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := syntheticWorkerConfig()
	base := t.TempDir()
	cfg.StagingParent = filepath.Join(base, "staging")
	cfg.LeaseDir = filepath.Join(base, "leases")
	cfg.OperatorConfigRoots = []string{filepath.Join(base, "operator")}
	helper := "/run/codemcp/worker-helper/service.sock"
	nonces := filepath.Join(base, "nonces-not-provisioned")
	key := bytes.Repeat([]byte{0x6a}, 32)
	service, err := NewLinuxHelperWorkerService(cfg, key, nonces, helper)
	if service != nil || !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("separate helper path must reach the independent provisioning check: service=%v err=%v", service, err)
	}
	if !bytes.Equal(key, bytes.Repeat([]byte{0x6a}, 32)) {
		t.Fatal("constructor cleared the caller's signing key")
	}
}

func TestLinuxHelperWorkerServiceRejectsOverlappingPathsBeforeProvisioning(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := syntheticWorkerConfig()
	cfg.LeaseDir = "/var/lib/codemcp/worker-leases"
	helper := "/run/codemcp/worker-helper/service.sock"
	nonces := "/var/lib/codemcp/worker-grant-nonces"
	for _, tc := range []struct {
		name string
		edit func(*Config, *string, *string)
	}{
		{"nonce_in_socket_directory", func(_ *Config, nonce, _ *string) { *nonce = filepath.Join(filepath.Dir(helper), "nonces") }},
		{"nonce_is_socket_directory", func(_ *Config, nonce, _ *string) { *nonce = filepath.Dir(helper) }},
		{"nonce_contains_socket_directory", func(_ *Config, nonce, _ *string) { *nonce = filepath.Dir(filepath.Dir(helper)) }},
		{"socket_in_nonce_directory", func(_ *Config, _, socket *string) { *socket = filepath.Join(nonces, "service.sock") }},
		{"nonce_in_staging", func(c *Config, nonce, _ *string) { *nonce = filepath.Join(c.StagingParent, "nonces") }},
		{"nonce_contains_staging", func(c *Config, nonce, _ *string) { *nonce = filepath.Dir(c.StagingParent) }},
		{"nonce_is_lease_directory", func(c *Config, nonce, _ *string) { *nonce = c.LeaseDir }},
		{"nonce_in_operator_root", func(c *Config, nonce, _ *string) { *nonce = filepath.Join(c.OperatorConfigRoots[0], "nonces") }},
		{"socket_in_staging", func(c *Config, _, socket *string) { *socket = filepath.Join(c.StagingParent, "helper.sock") }},
		{"socket_contains_staging", func(c *Config, _, socket *string) { c.StagingParent = filepath.Join(*socket, "staging") }},
		{"socket_in_lease_directory", func(c *Config, _, socket *string) { *socket = filepath.Join(c.LeaseDir, "helper.sock") }},
		{"socket_in_operator_root", func(c *Config, _, socket *string) { *socket = filepath.Join(c.OperatorConfigRoots[0], "helper.sock") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			copyCfg, nonce, socket := cfg, nonces, helper
			copyCfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
			tc.edit(&copyCfg, &nonce, &socket)
			service, err := NewLinuxHelperWorkerService(copyCfg, bytes.Repeat([]byte{0x6a}, 32), nonce, socket)
			if service != nil || !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("overlapping paths reached provisioning: service=%v err=%v", service, err)
			}
		})
	}
}
