//go:build linux

package provision

import (
	"errors"
	"testing"
)

func TestReadinessSyntheticPrincipals(t *testing.T) {
	cfg, _ := brokerFixture(t)
	lookup := func(uid int) (principalGroups, error) {
		switch uid {
		case cfg.BrokerUID:
			return principalGroups{primary: 1001, members: []int{1001}}, nil
		case cfg.ControllerUID:
			return principalGroups{primary: 1002, members: []int{1002}}, nil
		case cfg.WorkerUID:
			return principalGroups{primary: 1003, members: []int{1003, 2200}}, nil
		default:
			return principalGroups{}, ErrIdentity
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
	_, err := verifyReadinessWithPrincipal(ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}, func(uid int) (principalGroups, error) {
		if uid == cfg.WorkerUID {
			return principalGroups{}, errors.New("worker unavailable")
		}
		return principalGroups{primary: 1001}, nil
	})
	if !errors.Is(err, ErrIdentity) {
		t.Fatalf("missing worker: %v", err)
	}
}

func TestReadinessRejectsSharedPrincipalGroups(t *testing.T) {
	cfg, _ := brokerFixture(t)
	req := ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}
	report, err := verifyReadinessWithPrincipal(req, func(uid int) (principalGroups, error) {
		if uid == cfg.WorkerUID {
			return principalGroups{primary: 1003}, nil
		}
		return principalGroups{primary: 1001}, nil
	})
	if !errors.Is(err, ErrIdentity) || report.PrerequisitesVerified || report.NativeWorkerReady {
		t.Fatalf("shared broker/controller group accepted: report=%+v err=%v", report, err)
	}
}

func TestReadinessRejectsCrossPrincipalSupplementaryGroups(t *testing.T) {
	cfg, _ := brokerFixture(t)
	req := ReadinessRequest{Operation: Install, InspectionAcknowledged: true, Storage: cfg}
	for _, tc := range []struct {
		name string
		uid  int
		gid  int
	}{
		{"worker_in_broker_group", cfg.WorkerUID, 1001},
		{"worker_in_controller_group", cfg.WorkerUID, 1002},
		{"controller_in_broker_group", cfg.ControllerUID, 1001},
		{"broker_in_worker_group", cfg.BrokerUID, 1003},
		{"worker_in_root_group", cfg.WorkerUID, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report, err := verifyReadinessWithPrincipal(req, func(uid int) (principalGroups, error) {
				gid := 1001
				switch uid {
				case cfg.ControllerUID:
					gid = 1002
				case cfg.WorkerUID:
					gid = 1003
				}
				principal := principalGroups{primary: gid, members: []int{gid}}
				if uid == tc.uid {
					principal.members = append(principal.members, tc.gid)
				}
				return principal, nil
			})
			if !errors.Is(err, ErrIdentity) || report.IdentityVerified || report.PrerequisitesVerified || report.NativeWorkerReady {
				t.Fatalf("cross-principal group accepted: report=%+v err=%v", report, err)
			}
		})
	}
}
