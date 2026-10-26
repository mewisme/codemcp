package application

import (
	"context"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/cftunnel"
)

type fakeCFTunnelManager struct {
	status        cftunnel.Status
	statusErr     error
	installResult cftunnel.InstallResult
	installErr    error
	calls         []string
}

func (m *fakeCFTunnelManager) Status() (cftunnel.Status, error) {
	m.calls = append(m.calls, "status")
	return m.status, m.statusErr
}
func (m *fakeCFTunnelManager) Probe(context.Context) (cftunnel.ProbeResult, error) {
	m.calls = append(m.calls, "probe")
	return cftunnel.ProbeResult{Status: m.status, Version: m.status.Version}, nil
}
func (m *fakeCFTunnelManager) Install(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "install")
	if m.installResult.Status.Source == "" {
		m.installResult = cftunnel.InstallResult{Status: m.status, Installed: true}
	}
	return m.installResult, m.installErr
}
func (m *fakeCFTunnelManager) Update(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "update")
	return cftunnel.InstallResult{Status: m.status}, nil
}
func (m *fakeCFTunnelManager) Remove() (cftunnel.RemoveResult, error) {
	m.calls = append(m.calls, "remove")
	return cftunnel.RemoveResult{Status: m.status}, nil
}
func (m *fakeCFTunnelManager) ResolvePath() (string, error) { return "", cftunnel.ErrLinkedLibrary }

func TestCFTunnelEnsureReadOnly(t *testing.T) {
	cfg := config.Default()
	cfg.Telegram.Enabled = true
	cfg.Telegram.LogsMiniApp.Enabled = true
	for _, tt := range []struct {
		name   string
		status cftunnel.Status
		want   string
	}{
		{"linked", cftunnel.Status{Source: cftunnel.SourceLinked, Version: "v0.1.1", Verified: true}, "available"},
		{"missing", cftunnel.Status{Source: cftunnel.SourceUnavailable}, "unavailable"},
		{"legacy binary not accepted", cftunnel.Status{Source: cftunnel.SourceManaged, Path: "/bin/cf-tunnel", Verified: true}, "unavailable"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m := &fakeCFTunnelManager{status: tt.status}
			s := NewCFTunnelServiceWithManager(m)
			s.LoadConfig = func() (config.Config, error) { return cfg, nil }
			result, err := s.EnsureAvailable(t.Context())
			if err != nil || result.State != tt.want || len(m.calls) != 1 || m.calls[0] != "status" {
				t.Fatalf("result=%+v err=%v calls=%v", result, err, m.calls)
			}
		})
	}
}

func TestCFTunnelEndpointValidation(t *testing.T) {
	for _, raw := range []string{"http://example.com/mcp", "https://user:pass@example.com", "https://example.com?token=secret", "https://example.com:8443"} {
		if got := cfHTTPSURL(raw); got != "" {
			t.Fatalf("unsafe URL accepted: %q", got)
		}
	}
	if got := cfHTTPSURL("https://example.com/mcp"); got != "https://example.com/mcp" {
		t.Fatalf("valid URL rejected: %q", got)
	}
	if got := cfHTTPSHost("example.com/path"); got != "" {
		t.Fatalf("invalid host accepted: %q", got)
	}
}
func TestCFTunnelEnsureDisabled(t *testing.T) {
	cfg := config.Default()
	cfg.Telegram.Enabled = false
	m := &fakeCFTunnelManager{}
	s := NewCFTunnelServiceWithManager(m)
	s.LoadConfig = func() (config.Config, error) { return cfg, nil }
	r, err := s.EnsureAvailable(t.Context())
	if err != nil || r.State != "skipped" || len(m.calls) != 0 {
		t.Fatalf("result=%+v err=%v calls=%v", r, err, m.calls)
	}
}
func TestCFTunnelOperationsStatusProbe(t *testing.T) {
	m := &fakeCFTunnelManager{status: cftunnel.Status{Source: cftunnel.SourceLinked, Verified: true}}
	d := NewDispatcher()
	if err := BindCFTunnelOperations(d, NewCFTunnelServiceWithManager(m)); err != nil {
		t.Fatal(err)
	}
	for _, op := range []capability.ID{capability.IntegrationCFStatus, capability.IntegrationCFProbe} {
		if _, err := d.Dispatch(t.Context(), DispatchRequest{Operation: op}); err != nil {
			t.Fatalf("%s: %v", op, err)
		}
	}
	if len(m.calls) != 2 || m.calls[0] != "status" || m.calls[1] != "probe" {
		t.Fatalf("calls=%v", m.calls)
	}
}
func TestCFTunnelDefaultMutationsDenied(t *testing.T) {
	s := NewCFTunnelService()
	if _, err := s.Install(context.Background()); !errors.Is(err, cftunnel.ErrLinkedLibrary) {
		t.Fatal(err)
	}
}
