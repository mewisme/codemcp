package provision

import "errors"

type Operation string

const (
	Install   Operation = "install"
	Repair    Operation = "repair"
	Uninstall Operation = "uninstall"
)

var ErrInspectionAcknowledgementRequired = errors.New("credential broker provisioning: explicit read-only inspection acknowledgement required")

// ReadinessRequest is a read-only preflight, not an authorization to install,
// repair, uninstall, or access protected credentials. The acknowledgement is
// deliberately not an operator approval or an authentication capability.
type ReadinessRequest struct {
	Operation              Operation
	InspectionAcknowledged bool
	Storage                Config
}

type ReadinessReport struct {
	Operation             Operation
	StorageVerified       bool
	IdentityVerified      bool
	PrerequisitesVerified bool
	NativeWorkerReady     bool
}

// VerifyReadiness only inspects existing broker-owned storage and OS accounts.
// Success does not grant native worker execution or authorize any mutation.
func VerifyReadiness(req ReadinessRequest) (ReadinessReport, error) {
	return verifyReadiness(req)
}
