package provision

import "errors"

var (
	ErrUnsupported   = errors.New("credential broker storage: OS ownership and ACL verification unavailable")
	ErrIdentity      = errors.New("credential broker storage: independent provisioned process identities required")
	ErrUnsafePath    = errors.New("credential broker storage: unsafe ownership, path, or permissions")
	ErrUnprovisioned = errors.New("credential broker storage: externally provisioned key and database required")
	ErrIncompatible  = errors.New("credential broker storage: existing database state is invalid or incomplete")
)

// Config must come from trusted service provisioning, not an agent or the operator's config root.
type Config struct {
	StorageRoot   string
	KeyPath       string
	DatabasePath  string
	BrokerUID     int
	ControllerUID int
	WorkerUID     int

	// Permits inspection of a never-created database; does not authorize its creation or reset.
	AllowMissingDatabase bool
}
