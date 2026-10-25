//go:build windows

package platform

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsPipePreflight(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "S-1-5-18", Controller: "S-1-5-19", Worker: "S-1-5-20"}, Endpoint: `\\.\pipe\broker-test`, ServiceDefinition: "broker", HelperPath: "helper"}
	r, err := Inspect(cfg)
	if !errors.Is(err, ErrUnprovisioned) || r.PrincipalsVerified || r.WorkerReady {
		t.Fatalf("%+v: %v", r, err)
	}
	cfg.Endpoint = `\\remote\pipe\broker-test`
	if _, err := Inspect(cfg); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
func TestWindowsRejectsServiceAccountMismatch(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "S-1-5-18", Controller: "S-1-5-19", Worker: "S-1-5-20"}, Endpoint: `\\.\pipe\broker-test`, ServiceDefinition: "broker", HelperPath: `C:\broker.exe`}
	p := windowsProbe{
		service: func(string) (windowsServiceEvidence, error) {
			return windowsServiceEvidence{account: "different", binary: cfg.HelperPath, running: true}, nil
		},
		lookupSID: func(string) (*windows.SID, error) { return windows.StringToSid("S-1-5-19") },
		security: func(string, windows.SE_OBJECT_TYPE) (*windows.SECURITY_DESCRIPTOR, error) {
			t.Fatal("must reject service identity before ACL check")
			return nil, nil
		},
	}
	r, err := inspectWindows(cfg, p)
	if !errors.Is(err, ErrUnprovisioned) || r.PrincipalsVerified || r.ServiceVerified {
		t.Fatalf("%+v: %v", r, err)
	}
}
func TestWindowsRejectsMissingServiceDACL(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "S-1-5-18", Controller: "S-1-5-19", Worker: "S-1-5-20"}, Endpoint: `\\.\pipe\broker-test`, ServiceDefinition: "broker", HelperPath: `C:\broker.exe`}
	p := windowsProbe{
		service: func(string) (windowsServiceEvidence, error) {
			return windowsServiceEvidence{account: "broker", binary: cfg.HelperPath, running: true}, nil
		},
		lookupSID: func(string) (*windows.SID, error) { return windows.StringToSid("S-1-5-18") },
		security:  func(string, windows.SE_OBJECT_TYPE) (*windows.SECURITY_DESCRIPTOR, error) { return nil, nil },
	}
	r, err := inspectWindows(cfg, p)
	if !errors.Is(err, ErrUnprovisioned) || r.ServiceVerified || r.EndpointVerified {
		t.Fatalf("%+v: %v", r, err)
	}
}
