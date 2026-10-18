package application

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/codegraph"
	"go.mewis.me/codemcp/internal/integrations/rtk"
)

type rejectingProbeTransport struct{ calls int }

func (transport *rejectingProbeTransport) RoundTrip(*http.Request) (*http.Response, error) {
	transport.calls++
	return nil, errors.New("unexpected external probe")
}

func TestTypeSafeProbeWithoutCredentialsNeverContactsProvider(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	configformat.SetRootPath(root)
	t.Cleanup(func() { configformat.SetRootPath("") })
	cfg := config.Default()
	cfg.Integrations.TypeSafe.Enabled = true
	transport := &rejectingProbeTransport{}
	service := &TypeSafeService{
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Root:       func() string { return root },
		HTTPClient: &http.Client{Transport: transport},
	}
	dispatcher := NewDispatcher()
	if err := BindTypeSafeOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	_, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.IntegrationTypeSafeProbe})
	if err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("unconfigured probe err = %v", err)
	}
	if transport.calls != 0 {
		t.Fatalf("provider contacted without credential: %d", transport.calls)
	}
	result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.IntegrationTypeSafeDoctor, Input: TypeSafeDoctorInput{Probe: false}})
	if err != nil {
		t.Fatal(err)
	}
	doctor, ok := result.Value.(TypeSafeDoctorResult)
	if !ok || doctor.Probe != nil || doctor.Status.State != TypeSafeMisconfigured {
		t.Fatalf("local doctor = %#v", result.Value)
	}
	if transport.calls != 0 {
		t.Fatal("local doctor attempted network probe")
	}
}

func TestIntegrationProbesDoNotInstallMissingExecutables(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	configformat.SetRootPath(root)
	t.Cleanup(func() { configformat.SetRootPath("") })
	t.Setenv("PATH", root)
	cfg := config.Default()
	cfg.Integrations.RTK.Enabled = true
	cfg.Integrations.CodeGraph.Enabled = true
	rtkService := &RTKService{LoadConfig: func() (config.Config, error) { return cfg, nil }, ManagedRoot: root}
	codeGraphService := &CodeGraphService{LoadConfig: func() (config.Config, error) { return cfg, nil }, ManagedRoot: root}
	dispatcher := NewDispatcher()
	if err := BindRTKOperations(dispatcher, rtkService); err != nil {
		t.Fatal(err)
	}
	if err := BindCodeGraphOperations(dispatcher, codeGraphService); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		operation capability.ID
		inspect   func(any) bool
	}{
		{capability.IntegrationRTKProbe, func(value any) bool {
			result, ok := value.(rtk.ProbeResult)
			return ok && result.Status.Enabled && !result.Status.Verified && !result.Status.ManagedInstalled && result.Status.Source == rtk.SourceUnavailable
		}},
		{capability.IntegrationCodeGraphProbe, func(value any) bool {
			result, ok := value.(codegraph.ProbeResult)
			return ok && result.Status.Enabled && !result.Status.Resolution.Verified && !result.Status.ManagedInstalled && result.Status.Resolution.Source == codegraph.ExecutableUnavailable
		}},
	}
	for _, test := range tests {
		t.Run(string(test.operation), func(t *testing.T) {
			result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: test.operation})
			if err == nil || !strings.Contains(err.Error(), "unavailable") {
				t.Fatalf("missing executable probe err = %v", err)
			}
			if result.Value != nil && !test.inspect(result.Value) {
				t.Fatalf("missing executable was marked verified: %#v", result.Value)
			}
		})
	}
}
