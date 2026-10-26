//go:build linux

package platform

import (
	"errors"
	"testing"
)

func TestLinuxPreflightRequiresMatchingUIDs(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "101", Controller: "102", Worker: "103"}, LinuxStorage: LinuxStorage{BrokerUID: 101, ControllerUID: 102, WorkerUID: 104}}
	report, err := Inspect(cfg)
	if !errors.Is(err, ErrInvalid) || report.WorkerReady {
		t.Fatalf("%+v %v", report, err)
	}
}

func TestLinuxPreflightNeverEquatesStorageWithLiveBrokerService(t *testing.T) {
	cfg := Config{Principals: Principals{Broker: "101", Controller: "102", Worker: "103"},
		LinuxStorage: LinuxStorage{BrokerUID: 101, ControllerUID: 102, WorkerUID: 103}}
	report, err := Inspect(cfg)
	if !errors.Is(err, ErrUnprovisioned) || report.ServiceVerified || report.EndpointVerified || report.WorkerReady {
		t.Fatalf("unprovisioned broker service was inferred from storage: %+v", report)
	}
}
