//go:build !linux

package provision

import (
	"errors"
	"testing"
)

func TestReadinessUnsupported(t *testing.T) {
	for _, op := range []Operation{Install, Repair, Uninstall} {
		report, err := VerifyReadiness(ReadinessRequest{Operation: op, InspectionAcknowledged: true})
		if !errors.Is(err, ErrUnsupported) || report.PrerequisitesVerified || report.NativeWorkerReady {
			t.Fatalf("%s: %+v %v", op, report, err)
		}
	}
}
