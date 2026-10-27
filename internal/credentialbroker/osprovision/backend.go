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
	"time"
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
type ScopedAuthority interface {
	Approve(context.Context, Proposal, Receipt) (context.Context, error)
}
type ApprovalFinalizer interface {
	FinishApproval(context.Context)
}
type Backend interface {
	Inspect(context.Context, Resource) (Observation, error)
	Create(context.Context, Resource) error
	Repair(context.Context, Resource) error
	Remove(context.Context, Resource) error
	ReloadUnits(context.Context) error
}
type ServiceAction string

const (
	EnableService  ServiceAction = "enable"
	StartService   ServiceAction = "start"
	StopService    ServiceAction = "stop"
	DisableService ServiceAction = "disable"
)

type ServiceBackend interface {
	Service(context.Context, ServiceAction, Resource) error
}
type ServiceState struct {
	Enabled bool
	Active  bool
}
type ServiceStateBackend interface {
	InspectService(context.Context, Resource) (ServiceState, error)
}
type RollbackBackend interface {
	UndoCreated(context.Context, Resource) error
}
type ServiceRollbackBackend interface {
	UndoService(context.Context, ServiceAction, Resource) error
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

func (r Resource) Validate() error {
	if r.Kind == Principal || r.Kind == Directory {
		if r.UID <= 0 || r.GID <= 0 || uint64(r.UID) >= uint64(^uint32(0)) || uint64(r.GID) >= uint64(^uint32(0)) {
			return ErrUnsafe
		}
	}
	switch r.Kind {
	case Principal:
		if (r.Name != "cm_broker" && r.Name != "cm_worker") || r.Mode != 0 || r.Digest != "" {
			return ErrUnsafe
		}
	case Directory:
		if r.Name != "/run/codemcp/broker" && r.Name != "/run/codemcp/worker" && r.Name != "/var/lib/codemcp/broker" && r.Name != "/var/lib/codemcp/worker" {
			return ErrUnsafe
		}
		if r.Digest != "" || (r.Mode != 0700 && r.Mode != 02710) {
			return ErrUnsafe
		}
	case Unit:
		if r.Name != "/etc/systemd/system/codemcp-credential-broker.service" && r.Name != "/etc/systemd/system/codemcp-worker-helper.service" {
			return ErrUnsafe
		}
		if r.UID != 0 || r.GID != 0 || r.Mode != 0 || len(r.Digest) != 64 {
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
	return nil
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
		if err := r.Validate(); err != nil {
			return err
		}
		key := string(r.Kind) + ":" + r.Name
		if seen[key] {
			return ErrUnsafe
		}
		seen[key] = true
		if r.Kind == Principal {
			if (principalUIDs[r.UID] != "" && principalUIDs[r.UID] != r.Name) ||
				(principalGIDs[r.GID] != "" && principalGIDs[r.GID] != r.Name) {
				return ErrUnsafe
			}
			principalUIDs[r.UID] = r.Name
			principalGIDs[r.GID] = r.Name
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
	if scoped, ok := a.(ScopedAuthority); ok {
		ctx, e = scoped.Approve(ctx, p, receipt)
	} else {
		e = a.ConsumeApproval(ctx, receipt)
	}
	if e != nil {
		return result, fmt.Errorf("%w: %v", ErrAuthority, e)
	}
	if finalizer, ok := a.(ApprovalFinalizer); ok {
		defer finalizer.FinishApproval(ctx)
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
		if o.Exists && (!o.OperatorOwned || (r.Kind == Principal && !matches(r, o)) || (p.Operation == Uninstall && !matches(r, o))) {
			return result, ErrUnsafe
		}
		observations[i] = o
	}
	created := []Resource{}
	defer func() {
		if err == nil {
			return
		}
		rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		for i := len(created) - 1; i >= 0; i-- {
			r := created[i]
			o, e := b.Inspect(rollbackCtx, r)
			if e != nil || !o.Exists || !o.SafeChain || !o.NoFollow || !o.OperatorOwned || !matches(r, o) {
				result.Events = append(result.Events, Event{"rollback", r, "manual-reconciliation-required"})
				continue
			}
			if r.Kind == Unit {
				if serviceRollback, ok := b.(ServiceRollbackBackend); ok {
					for _, action := range []ServiceAction{StopService, DisableService} {
						if e = serviceRollback.UndoService(rollbackCtx, action, r); e != nil {
							result.Events = append(result.Events, Event{"rollback", r, "service-reconciliation-required"})
							break
						}
					}
					if e != nil {
						continue
					}
				}
			}
			if undo, ok := b.(RollbackBackend); ok {
				e = undo.UndoCreated(rollbackCtx, r)
			} else {
				e = b.Remove(rollbackCtx, r)
			}
			if e != nil {
				result.Events = append(result.Events, Event{"rollback", r, "failed"})
			} else {
				result.Events = append(result.Events, Event{"rollback", r, "removed"})
			}
		}
	}()
	unitsChanged := false
	services, hasServices := b.(ServiceBackend)
	states, hasStates := b.(ServiceStateBackend)
	for _, r := range p.Resources {
		if r.Kind == Unit && (!hasServices || !hasStates) {
			return result, ErrUnsupported
		}
	}
	type serviceChange struct {
		resource Resource
		before   ServiceState
		after    ServiceState
	}
	serviceChanges := []serviceChange{}
	defer func() {
		if err == nil {
			return
		}
		rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		for i := len(serviceChanges) - 1; i >= 0; i-- {
			change := serviceChanges[i]
			current, e := states.InspectService(rollbackCtx, change.resource)
			if e == nil && current == change.before {
				continue
			}
			if e != nil || current != change.after {
				result.Events = append(result.Events, Event{"service-rollback", change.resource, "manual-reconciliation-required"})
				err = errors.Join(err, fmt.Errorf("%w: service state cannot be safely restored: %s", ErrUnsafe, change.resource.Name))
				continue
			}
			var actions []ServiceAction
			if change.before.Active && !current.Active {
				actions = append(actions, StartService)
			} else if !change.before.Active && current.Active {
				actions = append(actions, StopService)
			}
			if change.before.Enabled && !current.Enabled {
				actions = append(actions, EnableService)
			} else if !change.before.Enabled && current.Enabled {
				actions = append(actions, DisableService)
			}
			for _, action := range actions {
				var rollback error
				if inverse, ok := b.(ServiceRollbackBackend); ok {
					rollback = inverse.UndoService(rollbackCtx, action, change.resource)
				} else {
					rollback = services.Service(rollbackCtx, action, change.resource)
				}
				if rollback != nil {
					result.Events = append(result.Events, Event{"service-rollback", change.resource, "failed"})
					err = errors.Join(err, fmt.Errorf("%w: service rollback failed: %v", ErrUnsafe, rollback))
					break
				}
				result.Events = append(result.Events, Event{string(action), change.resource, "restored"})
			}
		}
	}()
	changeService := func(r Resource, action ServiceAction) error {
		before, e := states.InspectService(ctx, r)
		if e != nil {
			return e
		}
		after := before
		switch action {
		case EnableService:
			after.Enabled = true
		case DisableService:
			after.Enabled = false
		case StartService:
			after.Active = true
		case StopService:
			after.Active = false
		}
		if after == before {
			return nil
		}
		serviceChanges = append(serviceChanges, serviceChange{r, before, after})
		if e := services.Service(ctx, action, r); e != nil {
			return e
		}
		result.Events = append(result.Events, Event{Action: string(action), Resource: r, Outcome: "ok"})
		result.Changed = true
		return nil
	}
	order := make([]int, 0, len(p.Resources))
	for _, kind := range []Kind{Principal, Directory, Unit} {
		for i, r := range p.Resources {
			if r.Kind == kind {
				order = append(order, i)
			}
		}
	}
	if p.Operation == Uninstall {
		for i, j := 0, len(order)-1; i < j; i, j = i+1, j-1 {
			order[i], order[j] = order[j], order[i]
		}
		for _, i := range order {
			r := p.Resources[i]
			if r.Kind != Unit || !observations[i].Exists {
				continue
			}
			for _, action := range []ServiceAction{StopService, DisableService} {
				if e = changeService(r, action); e != nil {
					return result, fmt.Errorf("%w: %s %s: %w", ErrUnsafe, action, r.Name, e)
				}
			}
		}
	}
	for _, i := range order {
		r := p.Resources[i]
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
				if p.Operation != Repair {
					err = ErrUnsafe
					return
				}
				if e = b.Repair(ctx, r); e != nil {
					err = e
					return
				}
				result.Events = append(result.Events, Event{"repair", r, "ok"})
				result.Changed = true
				if r.Kind == Unit {
					unitsChanged = true
				}
			}
		case Uninstall:
			if !o.Exists {
				continue
			}
			if !o.OperatorOwned || !matches(r, o) {
				err = ErrUnsafe
				return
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
	if p.Operation != Uninstall {
		for _, i := range order {
			r := p.Resources[i]
			if r.Kind != Unit {
				continue
			}
			for _, action := range []ServiceAction{EnableService, StartService} {
				if e = changeService(r, action); e != nil {
					err = fmt.Errorf("%w: %s %s: %w", ErrUnsafe, action, r.Name, e)
					return
				}
			}
		}
	}
	return
}
