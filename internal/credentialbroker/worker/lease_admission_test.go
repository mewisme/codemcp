package worker

import (
	"errors"
	"strings"
	"testing"
)

func TestOperationLeaseRequiresMatchingRootAndLifecycle(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	_, req := syntheticWorkerConfig()
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2}}
	for _, state := range []string{"pending", "ready", "releasing", "released"} {
		for _, operation := range []Operation{OperationProvision, OperationVerify, OperationRelease, OperationLaunch, "unknown"} {
			t.Run(state+"/"+string(operation), func(t *testing.T) {
				record := leaseRecord{Lease: lease, State: state, SupervisorID: strings.Repeat("a", 64)}
				journal := &leaseJournal{Records: map[string]leaseRecord{req.Root: record}}
				want := operation == OperationProvision && state == "pending" ||
					operation == OperationVerify && (state == "pending" || state == "ready") ||
					operation == OperationRelease && state == "releasing" || operation == OperationLaunch && state == "ready"
				got, err := operationLeaseRecord(journal, lease, operation)
				if (err == nil) != want || err == nil && got != record {
					t.Fatalf("operation admission: record=%+v error=%v allowed=%v", got, err, want)
				}
				changed := lease
				changed.File.Inode++
				if _, err := operationLeaseRecord(journal, changed, operation); !errors.Is(err, ErrLease) {
					t.Fatalf("changed root admitted: %v", err)
				}
				changed = lease
				changed.Request.AttemptID += "-retry"
				if _, err := operationLeaseRecord(journal, changed, operation); !errors.Is(err, ErrLease) {
					t.Fatalf("changed attempt admitted: %v", err)
				}
			})
		}
	}
	for _, supervisor := range []string{"", strings.Repeat("A", 64), strings.Repeat("a", 63)} {
		journal := &leaseJournal{Records: map[string]leaseRecord{req.Root: {Lease: lease, State: "ready", SupervisorID: supervisor}}}
		if _, err := operationLeaseRecord(journal, lease, OperationLaunch); !errors.Is(err, ErrLease) {
			t.Fatalf("unowned process launch admitted: %v", err)
		}
	}
	if _, err := operationLeaseRecord(nil, lease, OperationProvision); !errors.Is(err, ErrLease) {
		t.Fatalf("missing journal admitted: %v", err)
	}
}
