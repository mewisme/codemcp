//go:build linux

package provision

import (
	"errors"
	"testing"
)

func TestReadinessSyntheticPrincipals(t *testing.T) {
	cfg, _ := brokerFixture(t)
	lookup := func(uid int) (string, error) {
		switch uid {
		case cfg.BrokerUID:
			return "1001", nil
		case cfg.ControllerUID:
			return "1002", nil
		case cfg.WorkerUID:
			return "1003", nil
		default:
			return "", ErrIdentity
		}
	}
	for _, op := range []Operation{Install, Repair, Uninstall} {
		report, err := verifyReadinessWithPrincipal(ReadinessRequest{Operation: op, InspectionAcknowledged: true, Storage: cfg}, lookup)
		if err != nil || !report.PrerequisitesVerified || report.NativeWorkerReady || !report.IdentityVerified || !report.StorageVerified || report.Operation != op {
			t.Fatalf("%s: report=%+v err=%v", op, report, err)
		}
	}
	for _, tt := range []struct {
		name string
		edit func(*ReadinessRequest)
		want error
	}{
		{"unacknowledged", func(r *ReadinessRequest) { r.InspectionAcknowledged = false }, ErrInspectionAcknowledgementRequired},
		{"invalid_operation", func(r *ReadinessRequest) { r.Operation = "reset" }, ErrUnsupported},
		{"root_broker", func(r *ReadinessRequest) { r.Storage.BrokerUID = 0 }, ErrIdentity},
		{"root_worker", func(r *ReadinessRequest) { r.Storage.WorkerUID = 0 }, ErrIdentity},
		{"controller_broker", func(r *ReadinessRequest) { r.Storage.ControllerUID = r.Storage.BrokerUID }, ErrIdentity},
		{"worker_broker", func(r *ReadinessRequest) { r.Storage.WorkerUID = r.Storage.BrokerUID }, ErrIdentity},
		{"worker_controller", func(r *ReadinessRequest) { r.Storage.WorkerUID = r.Storage.ControllerUID }, ErrIdentity},
		{"wrong_storage", func(r *ReadinessRequest) { r.Storage.KeyPath += ".missing" }, ErrUnprovisioned},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}
			tt.edit(&req)
			report, err := verifyReadinessWithPrincipal(req, lookup)
			if !errors.Is(err, tt.want) || report.PrerequisitesVerified || report.NativeWorkerReady {
				t.Fatalf("report=%+v err=%v want=%v", report, err, tt.want)
			}
		})
	}
	_, err := verifyReadinessWithPrincipal(ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}, func(uid int) (string, error) {
		if uid == cfg.WorkerUID {
			return "", errors.New("worker unavailable")
		}
		return "1001", nil
	})
	if !errors.Is(err, ErrIdentity) {
		t.Fatalf("missing worker: %v", err)
	}
}

func TestReadinessRejectsSharedPrincipalGroups(t *testing.T) {
	cfg, _ := brokerFixture(t)
	req := ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}
	report, err := verifyReadinessWithPrincipal(req, func(uid int) (string, error) {
		if uid == cfg.WorkerUID {
			return "1003", nil
		}
		return "1001", nil
	})
	if !errors.Is(err, ErrIdentity) || report.PrerequisitesVerified || report.NativeWorkerReady {
		t.Fatalf("shared broker/controller group accepted: report=%+v err=%v", report, err)
	}
}
