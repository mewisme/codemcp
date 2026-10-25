package osprovision

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
)

var (
	ErrAuthority   = errors.New("osprovision: authenticated root authority and approved receipt required")
	ErrUnsafe      = errors.New("osprovision: unsafe or ambiguous resource state")
	ErrUnsupported = errors.New("osprovision: unsupported operation")
)

type Operation string

const (
	Install   Operation = "install"
	Repair    Operation = "repair"
	Uninstall Operation = "uninstall"
)

type Kind string

const (
	Principal Kind = "principal"
	Directory Kind = "directory"
	Unit      Kind = "unit"
)

type Resource struct {
	Kind   Kind   `json:"kind"`
	Name   string `json:"name"`
	UID    int    `json:"uid,omitempty"`
	GID    int    `json:"gid,omitempty"`
	Mode   uint32 `json:"mode,omitempty"`
	Digest string `json:"digest,omitempty"`
}
type Proposal struct {
	Platform  string     `json:"platform"`
	Operation Operation  `json:"operation"`
	Resources []Resource `json:"resources"`
}
type Receipt struct {
	ProposalDigest string
	Operation      Operation
	Operator       string
	Nonce          string
}
type Observation struct {
	Exists        bool
	OperatorOwned bool
	SafeChain     bool
	NoFollow      bool
	UID           int
	GID           int
	Mode          uint32
	Digest        string
}
type Authority interface {
	EffectiveUID(context.Context) (int, error)
	AuthenticatedRoot(context.Context) (bool, error)
	ConsumeApproval(context.Context, Receipt) error
}
type Backend interface {
	Inspect(context.Context, Resource) (Observation, error)
	Create(context.Context, Resource) error
	Repair(context.Context, Resource) error
	Remove(context.Context, Resource) error
	ReloadUnits(context.Context) error
}
type Event struct {
	Action   string
	Resource Resource
	Outcome  string
}
type Result struct {
	Changed bool
	Events  []Event
}

func Digest(p Proposal) (string, error) {
	if err := validate(p); err != nil {
		return "", err
	}
	b, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:]), nil
}

func validate(p Proposal) error {
	if p.Platform != "linux" && p.Platform != "wsl" {
		return ErrUnsupported
	}
	if p.Operation != Install && p.Operation != Repair && p.Operation != Uninstall {
		return ErrUnsupported
	}
	if len(p.Resources) == 0 || len(p.Resources) > 16 {
		return ErrUnsafe
	}
	seen := map[string]bool{}
	principalUIDs := map[int]string{}
	principalGIDs := map[int]string{}
	for _, r := range p.Resources {
		key := string(r.Kind) + ":" + r.Name
		if seen[key] {
			return ErrUnsafe
		}
		seen[key] = true
		switch r.Kind {
		case Principal:
			if r.Name != "cm_broker" && r.Name != "cm_worker" {
				return ErrUnsafe
			}
			if r.UID <= 0 || r.GID <= 0 || (principalUIDs[r.UID] != "" && principalUIDs[r.UID] != r.Name) ||
				(principalGIDs[r.GID] != "" && principalGIDs[r.GID] != r.Name) {
				return ErrUnsafe
			}
			principalUIDs[r.UID] = r.Name
			principalGIDs[r.GID] = r.Name
		case Directory:
			if r.Name != "/run/codemcp/broker" && r.Name != "/run/codemcp/worker" && r.Name != "/var/lib/codemcp/broker" && r.Name != "/var/lib/codemcp/worker" {
				return ErrUnsafe
			}
			if r.UID <= 0 || r.GID <= 0 || (r.Mode != 0700 && r.Mode != 02710) {
				return ErrUnsafe
			}
		case Unit:
			if r.Name != "/etc/systemd/system/codemcp-credential-broker.service" && r.Name != "/etc/systemd/system/codemcp-worker-helper.service" {
				return ErrUnsafe
			}
			if len(r.Digest) != 64 {
				return ErrUnsafe
			}
			for _, c := range r.Digest {
				if !strings.ContainsRune("0123456789abcdef", c) {
					return ErrUnsafe
				}
			}
		default:
			return ErrUnsafe
		}
		if r.Kind != Principal && (path.Clean(r.Name) != r.Name || !path.IsAbs(r.Name)) {
			return ErrUnsafe
		}
	}
	return nil
}

func matches(r Resource, o Observation) bool {
	switch r.Kind {
	case Principal:
		return r.UID == o.UID && r.GID == o.GID
	case Directory:
		return r.UID == o.UID && r.GID == o.GID && r.Mode == o.Mode
	case Unit:
		return r.Digest == o.Digest
	}
	return false
}

func Execute(ctx context.Context, p Proposal, receipt Receipt, a Authority, b Backend) (result Result, err error) {
	digest, e := Digest(p)
	if e != nil {
		return result, e
	}
	if a == nil || b == nil || receipt.ProposalDigest != digest || receipt.Operation != p.Operation || receipt.Operator == "" || receipt.Nonce == "" {
		return result, ErrAuthority
	}
	uid, e := a.EffectiveUID(ctx)
	if e != nil || uid != 0 {
		return result, ErrAuthority
	}
	trusted, e := a.AuthenticatedRoot(ctx)
	if e != nil || !trusted {
		return result, ErrAuthority
	}
	if e = a.ConsumeApproval(ctx, receipt); e != nil {
		return result, fmt.Errorf("%w: %v", ErrAuthority, e)
	}
	// Inspect every resource before mutation; adapters must prove each ancestor via
	// root-anchored O_NOFOLLOW descriptor traversal, and inspect the final inode.
	observations := make([]Observation, len(p.Resources))
	for i, r := range p.Resources {
		o, e := b.Inspect(ctx, r)
		if e != nil {
			return result, fmt.Errorf("%w: inspect %s: %v", ErrUnsafe, r.Name, e)
		}
		if !o.SafeChain || !o.NoFollow {
			return result, ErrUnsafe
		}
		if o.Exists && (!o.OperatorOwned || !matches(r, o)) && (p.Operation == Uninstall || r.Kind == Principal || !o.OperatorOwned) {
			return result, ErrUnsafe
		}
		observations[i] = o
	}
	created := []Resource{}
	defer func() {
		if err == nil {
			return
		}
		for i := len(created) - 1; i >= 0; i-- {
			r := created[i]
			o, e := b.Inspect(ctx, r)
			if e != nil || !o.Exists || !o.SafeChain || !o.NoFollow || !o.OperatorOwned || !matches(r, o) {
				result.Events = append(result.Events, Event{"rollback", r, "manual-reconciliation-required"})
				continue
			}
			if e = b.Remove(ctx, r); e != nil {
				result.Events = append(result.Events, Event{"rollback", r, "failed"})
			} else {
				result.Events = append(result.Events, Event{"rollback", r, "removed"})
			}
		}
	}()
	unitsChanged := false
	for i, r := range p.Resources {
		o := observations[i]
		switch p.Operation {
		case Install, Repair:
			if !o.Exists {
				if e = b.Create(ctx, r); e != nil {
					err = e
					return
				}
				created = append(created, r)
				result.Events = append(result.Events, Event{"create", r, "ok"})
				result.Changed = true
				if r.Kind == Unit {
					unitsChanged = true
				}
			} else if !matches(r, o) {
				if !o.OperatorOwned || r.Kind == Principal {
					err = ErrUnsafe
					return
				}
				err = ErrUnsafe
				return
			}
		case Uninstall:
			if !o.Exists {
				continue
			}
			if !o.OperatorOwned || !matches(r, o) {
				err = ErrUnsafe
				return
			}
			// Principal deletion is prohibited: uid reuse, shared ownership and
			// dependent services cannot be proven absent by this bounded backend.
			if r.Kind == Principal {
				continue
			}
			if e = b.Remove(ctx, r); e != nil {
				err = e
				return
			}
			result.Events = append(result.Events, Event{"remove", r, "ok"})
			result.Changed = true
			if r.Kind == Unit {
				unitsChanged = true
			}
		}
	}
	if unitsChanged {
		if e = b.ReloadUnits(ctx); e != nil {
			err = e
			return
		}
		result.Events = append(result.Events, Event{Action: "reload-systemd", Outcome: "ok"})
	}
	return
}
