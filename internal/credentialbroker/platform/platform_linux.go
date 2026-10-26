//go:build linux

package platform

import (
	"errors"
	"fmt"
	"runtime"
	"strconv"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func inspect(cfg Config) (Report, error) {
	report := Report{Platform: runtime.GOOS}
	if err := cfg.Principals.validate(); err != nil {
		return report, err
	}
	s := cfg.LinuxStorage
	if cfg.Principals.Broker != strconv.Itoa(s.BrokerUID) || cfg.Principals.Controller != strconv.Itoa(s.ControllerUID) || cfg.Principals.Worker != strconv.Itoa(s.WorkerUID) {
		return report, fmt.Errorf("%w: principal and storage UID mismatch", ErrInvalid)
	}
	if cfg.Endpoint != "" || cfg.ServiceDefinition != "" || cfg.HelperPath != "" {
		return report, fmt.Errorf("%w: Linux delegates exclusively to existing provisioning", ErrInvalid)
	}
	result, err := provision.VerifyReadiness(provision.ReadinessRequest{
		Operation: provision.Repair, InspectionAcknowledged: true,
		Storage: provision.Config{StorageRoot: s.Root, KeyPath: s.KeyPath, DatabasePath: s.DatabasePath, BrokerUID: s.BrokerUID, ControllerUID: s.ControllerUID, WorkerUID: s.WorkerUID},
	})
	report.PrincipalsVerified = result.IdentityVerified
	// A private broker storage directory does not attest that an independent
	// OS service, its process UID, or its authenticated socket is live.
	// ServiceVerified and EndpointVerified require their own effective OS
	// proofs; storage readiness alone must never promote these flags.
	report.ServiceVerified = false
	report.EndpointVerified = false
	if err != nil {
		return report, errors.Join(ErrUnprovisioned, err)
	}
	// A positive storage check cannot satisfy the live-service and endpoint
	// boundaries represented by this cross-platform preflight.
	return report, ErrUnprovisioned
}
