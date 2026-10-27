package winprovision

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

var (
	ErrDenied      = errors.New("winprovision: elevated, independently approved operator required")
	ErrUnsafe      = errors.New("winprovision: unverified native identity, ACL, or provenance")
	ErrUnsupported = errors.New("winprovision: native mutation unavailable pending verified installer")
)

type Operation string

const (
	Install   Operation = "install"
	Repair    Operation = "repair"
	Uninstall Operation = "uninstall"
)

type Mode string

const (
	Simulate Mode = "simulate"
	Apply    Mode = "apply"
)

type Kind string

const (
	Service            Kind = "service"
	ProtectedDirectory Kind = "protected-directory"
)

type Resource struct {
	Kind    Kind   `json:"kind"`
	Name    string `json:"name"`
	Account string `json:"account,omitempty"`
	Image   string `json:"image,omitempty"`
}

type Proposal struct {
	Operation Operation `json:"operation"`
}

func (p Proposal) resources() ([]Resource, error) {
	if p.Operation != Install && p.Operation != Repair && p.Operation != Uninstall {
		return nil, ErrUnsafe
	}
	return []Resource{
		{Kind: ProtectedDirectory, Name: `C:\ProgramData\CodeMCP\broker\keys`},
		{Kind: ProtectedDirectory, Name: `C:\ProgramData\CodeMCP\broker\journal`},
		{Kind: Service, Name: "CodeMCPCredentialBroker", Account: `NT SERVICE\CodeMCPCredentialBroker`, Image: `C:\Program Files\CodeMCP\credentialbroker.exe`},
		{Kind: Service, Name: "CodeMCPWorkerHelper", Account: `NT SERVICE\CodeMCPWorkerHelper`, Image: `C:\Program Files\CodeMCP\workerhelper.exe`},
		{Kind: ProtectedDirectory, Name: `C:\ProgramData\CodeMCP\worker-helper\keys`},
		{Kind: ProtectedDirectory, Name: `C:\ProgramData\CodeMCP\worker-helper\journal`},
	}, nil
}

func Digest(p Proposal) (string, error) {
	r, err := p.resources()
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(struct {
		Operation Operation
		Resources []Resource
	}{p.Operation, r})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

type Observation struct {
	Exists             bool
	SafeAncestors      bool
	Managed            bool
	OwnerVerified      bool
	DescriptorVerified bool
	IdentityVerified   bool
	ImageVerified      bool
	PolicyMatched      bool
	Stopped            bool
	Empty              bool
	OriginalStartType  uint32
	OriginalSIDType    uint32
	Ownership          string
}

type Backend interface {
	Inspect(context.Context, Resource) (Observation, error)
	Create(context.Context, Resource) error
	Repair(context.Context, Resource, Observation) error
	Restore(context.Context, Resource, Observation) error
	Remove(context.Context, Resource) error
}

type Operator interface {
	ElevatedOperator(context.Context) (string, error)
}

type ApprovalStore interface {
	Consume(context.Context, Receipt) error
}

type Journal interface {
	Append(context.Context, Record) error
}

type MutationLocker interface {
	LockMutation(context.Context) (func() error, error)
}

type Receipt struct {
	ProposalDigest string    `json:"proposal_digest"`
	Operation      Operation `json:"operation"`
	OperatorSID    string    `json:"operator_sid"`
	Nonce          string    `json:"nonce"`
	ExpiresUnix    int64     `json:"expires_unix"`
	Signature      string    `json:"signature,omitempty"`
}

type nativePermitKey struct{}
type nativeRollbackKey struct{}

type nativePermit struct {
	mu       sync.Mutex
	changes  map[string]string
	used     map[string]bool
	reverted map[string]bool
	expected map[string]string
	created  map[string]string
}

func (p *nativePermit) bindCreated(r Resource, token string) bool {
	if p == nil || !validOwnershipToken(token) {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	key := string(r.Kind) + ":" + r.Name
	if p.changes[key] != "create" || !p.used[key] || p.reverted[key] || p.created[key] != "" {
		return false
	}
	if p.created == nil {
		p.created = map[string]string{}
	}
	p.created[key] = token
	return true
}

func (p *nativePermit) ownership(r Resource, rollback bool) string {
	if p == nil {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	key := string(r.Kind) + ":" + r.Name
	if rollback {
		return p.created[key]
	}
	return p.expected[key]
}

func (p *nativePermit) inFlight(r Resource, action string, rollback bool) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	key := string(r.Kind) + ":" + r.Name
	if !p.used[key] {
		return false
	}
	if rollback {
		return p.reverted[key] && (p.changes[key] == "create" && action == "remove" ||
			p.changes[key] == "repair" && action == "restore")
	}
	return !p.reverted[key] && p.changes[key] == action
}

func (p *nativePermit) claim(r Resource, action string, rollback bool) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	key := string(r.Kind) + ":" + r.Name
	if rollback {
		if !p.used[key] || p.reverted[key] || !(p.changes[key] == "create" && action == "remove" || p.changes[key] == "repair" && action == "restore") {
			return false
		}
		p.reverted[key] = true
		return true
	}
	if p.changes[key] != action || p.used[key] {
		return false
	}
	p.used[key] = true
	return true
}

func permitNativeMutation(ctx context.Context, r Resource, action string) bool {
	p, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	return p.claim(r, action, ctx.Value(nativeRollbackKey{}) != nil)
}

type Record struct {
	ProposalDigest string    `json:"proposal_digest"`
	ApprovalDigest string    `json:"approval_digest"`
	OperatorSID    string    `json:"operator_sid"`
	Operation      Operation `json:"operation"`
	Resource       string    `json:"resource"`
	Action         string    `json:"action"`
	Outcome        string    `json:"outcome"`
}

type Change struct {
	Resource Resource
	Action   string
}
type Result struct {
	Mode                   Mode
	Changes                []Change
	Events                 []Record
	RequiresReconciliation bool
	Retained               []Resource
}

type Config struct {
	Mode      Mode
	Backend   Backend
	Operator  Operator
	Approvals ApprovalStore
	Journal   Journal
	Receipt   Receipt
	Now       func() time.Time
}

func candidate(p Proposal, resources []Resource, observed []Observation) ([]Change, error) {
	order := append([]Resource(nil), resources...)
	if p.Operation == Uninstall {
		for i, j := 0, len(order)-1; i < j; i, j = i+1, j-1 {
			order[i], order[j] = order[j], order[i]
		}
	}
	states := map[string]Observation{}
	for i, r := range resources {
		states[r.Name] = observed[i]
	}
	var changes []Change
	for _, r := range order {
		o := states[r.Name]
		if !o.SafeAncestors {
			return nil, fmt.Errorf("%w: parent boundary %s", ErrUnsafe, r.Name)
		}
		if !o.Exists {
			if p.Operation != Uninstall {
				if r.Kind == Service && !o.ImageVerified {
					return nil, fmt.Errorf("%w: untrusted service image %s", ErrUnsafe, r.Name)
				}
				changes = append(changes, Change{r, "create"})
			}
			continue
		}
		if !o.Managed || !o.OwnerVerified || !o.DescriptorVerified || !o.IdentityVerified || (r.Kind == Service && !o.ImageVerified) {
			return nil, fmt.Errorf("%w: resource %s", ErrUnsafe, r.Name)
		}
		switch p.Operation {
		case Install:
			if !o.PolicyMatched {
				return nil, fmt.Errorf("%w: repair requires separate approval for %s", ErrUnsafe, r.Name)
			}
		case Repair:
			if !o.PolicyMatched {
				changes = append(changes, Change{r, "repair"})
			}
		case Uninstall:
			if !o.PolicyMatched || r.Kind == Service && !o.Stopped {
				return nil, fmt.Errorf("%w: unsafe removal %s", ErrUnsafe, r.Name)
			}
			if r.Kind == ProtectedDirectory {
				continue
			}
			changes = append(changes, Change{r, "remove"})
		}
	}
	return changes, nil
}

func checkReceipt(p Proposal, digest, operator string, receipt Receipt, now time.Time) error {
	if receipt.ProposalDigest != digest || receipt.Operation != p.Operation || receipt.OperatorSID != operator ||
		!strings.HasPrefix(operator, "S-1-5-21-") || len(receipt.Nonce) != 64 || len(receipt.ProposalDigest) != 64 ||
		receipt.ExpiresUnix <= now.Unix() || receipt.ExpiresUnix > now.Add(5*time.Minute).Unix() {
		return ErrDenied
	}
	for _, s := range []string{receipt.Nonce, receipt.ProposalDigest} {
		if _, err := hex.DecodeString(s); err != nil || strings.ToLower(s) != s {
			return ErrDenied
		}
	}
	return nil
}

func Run(ctx context.Context, p Proposal, cfg Config) (result Result, err error) {
	result.Mode = Simulate
	if ctx == nil {
		return result, ErrDenied
	}
	resources, err := p.resources()
	if err != nil {
		return result, err
	}
	if cfg.Backend == nil || cfg.Mode != "" && cfg.Mode != Simulate && cfg.Mode != Apply {
		return result, ErrUnsafe
	}
	if native, ok := cfg.Backend.(*Native); ok && native == nil {
		return result, ErrUnsafe
	}
	observed := make([]Observation, len(resources))
	for i, r := range resources {
		if err = ctx.Err(); err != nil {
			return result, err
		}
		if observed[i], err = cfg.Backend.Inspect(ctx, r); err != nil {
			return result, fmt.Errorf("%w: inspect %s: %v", ErrUnsafe, r.Name, err)
		}
	}
	result.Changes, err = candidate(p, resources, observed)
	if err == nil && p.Operation == Uninstall {
		for i, resource := range resources {
			if resource.Kind == ProtectedDirectory && observed[i].Exists {
				result.Retained = append(result.Retained, resource)
			}
		}
	}
	if err != nil || cfg.Mode != Apply {
		return result, err
	}
	if cfg.Operator == nil || cfg.Approvals == nil || cfg.Journal == nil {
		return result, ErrDenied
	}
	if isNativeBackend(cfg.Backend) && (cfg.Now != nil || !isNativeAdmission(cfg)) {
		return result, ErrDenied
	}
	digest, err := Digest(p)
	if err != nil {
		return result, err
	}
	operator, e := cfg.Operator.ElevatedOperator(ctx)
	if e != nil {
		return result, ErrDenied
	}
	now := time.Now()
	if cfg.Now != nil {
		now = cfg.Now()
	}
	if err = checkReceipt(p, digest, operator, cfg.Receipt, now); err != nil {
		return result, err
	}
	if locker, ok := cfg.Journal.(MutationLocker); ok {
		unlock, lockErr := locker.LockMutation(ctx)
		if lockErr != nil || unlock == nil {
			return result, errors.Join(ErrDenied, lockErr)
		}
		defer func() {
			if unlockErr := unlock(); unlockErr != nil {
				result.RequiresReconciliation = true
				err = errors.Join(err, unlockErr)
			}
		}()
		for i, resource := range resources {
			current, inspectErr := cfg.Backend.Inspect(ctx, resource)
			if inspectErr != nil || current != observed[i] {
				return result, ErrUnsafe
			}
		}
	} else if isNativeBackend(cfg.Backend) {
		return result, ErrDenied
	}
	now = time.Now()
	if cfg.Now != nil {
		now = cfg.Now()
	}
	if err = checkReceipt(p, digest, operator, cfg.Receipt, now); err != nil {
		return result, err
	}
	if err = cfg.Approvals.Consume(ctx, cfg.Receipt); err != nil {
		return result, fmt.Errorf("%w: approval unavailable: %v", ErrDenied, err)
	}
	if isNativeBackend(cfg.Backend) {
		permit := &nativePermit{changes: make(map[string]string, len(result.Changes)), used: map[string]bool{}, reverted: map[string]bool{},
			expected: map[string]string{}, created: map[string]string{}}
		for _, change := range result.Changes {
			permit.changes[string(change.Resource.Kind)+":"+change.Resource.Name] = change.Action
		}
		for i, resource := range resources {
			permit.expected[string(resource.Kind)+":"+resource.Name] = observed[i].Ownership
		}
		ctx = context.WithValue(ctx, nativePermitKey{}, permit)
	}
	result.Mode = Apply
	if len(result.Changes) == 0 && len(result.Retained) == 0 {
		return result, nil
	}
	receiptBytes, err := json.Marshal(cfg.Receipt)
	if err != nil {
		return result, ErrDenied
	}
	receiptHash := sha256.Sum256(receiptBytes)
	record := func(r Resource, action, outcome string) Record {
		return Record{ProposalDigest: digest, ApprovalDigest: hex.EncodeToString(receiptHash[:]), OperatorSID: operator, Operation: p.Operation, Resource: r.Name, Action: action, Outcome: outcome}
	}
	for _, resource := range result.Retained {
		event := record(resource, "retain", "protected-data-preserved")
		if err := cfg.Journal.Append(ctx, event); err != nil {
			return result, errors.Join(ErrUnsafe, err)
		}
		result.Events = append(result.Events, event)
	}
	performed := make([]Change, 0, len(result.Changes))
	rollback := func(cause error) (Result, error) {
		rbctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if isNativeBackend(cfg.Backend) {
			rbctx = context.WithValue(rbctx, nativeRollbackKey{}, true)
		}
		for i := len(performed) - 1; i >= 0; i-- {
			change := performed[i]
			var rollbackErr error
			switch change.Action {
			case "create":
				var current Observation
				current, rollbackErr = cfg.Backend.Inspect(rbctx, change.Resource)
				if rollbackErr == nil && current.Exists && current.SafeAncestors && current.Managed && current.OwnerVerified && current.DescriptorVerified && current.IdentityVerified && current.PolicyMatched && (change.Resource.Kind != Service || current.ImageVerified) {
					rollbackErr = cfg.Backend.Remove(rbctx, change.Resource)
				} else {
					rollbackErr = ErrUnsafe
				}
			case "repair":
				for j, r := range resources {
					if r.Name == change.Resource.Name {
						rollbackErr = cfg.Backend.Restore(rbctx, r, observed[j])
						break
					}
				}
			case "remove":
				rollbackErr = ErrUnsafe
			}
			outcome := "rolled-back"
			if rollbackErr != nil {
				outcome = "manual-reconciliation-required"
				result.RequiresReconciliation = true
			}
			event := record(change.Resource, "rollback-"+change.Action, outcome)
			result.Events = append(result.Events, event)
			if cfg.Journal.Append(rbctx, event) != nil {
				result.RequiresReconciliation = true
			}
		}
		return result, cause
	}
	for _, change := range result.Changes {
		var earlier Observation
		for i, r := range resources {
			if r.Name == change.Resource.Name {
				earlier = observed[i]
				break
			}
		}
		current, inspectErr := cfg.Backend.Inspect(ctx, change.Resource)
		if inspectErr != nil || current != earlier {
			return rollback(fmt.Errorf("%w: state changed before mutation %s", ErrUnsafe, change.Resource.Name))
		}
		currentOperator, operatorErr := cfg.Operator.ElevatedOperator(ctx)
		if operatorErr != nil || currentOperator != operator {
			return rollback(ErrDenied)
		}
		before := record(change.Resource, change.Action, "intent")
		if err = cfg.Journal.Append(ctx, before); err != nil {
			return rollback(fmt.Errorf("%w: provenance write: %v", ErrUnsafe, err))
		}
		var operationErr error
		switch change.Action {
		case "create":
			operationErr = cfg.Backend.Create(ctx, change.Resource)
		case "repair":
			for i, r := range resources {
				if r.Name == change.Resource.Name {
					operationErr = cfg.Backend.Repair(ctx, r, observed[i])
					break
				}
			}
		case "remove":
			operationErr = cfg.Backend.Remove(ctx, change.Resource)
		default:
			operationErr = ErrUnsupported
		}
		if operationErr != nil {
			result.RequiresReconciliation = true
			_ = cfg.Journal.Append(context.WithoutCancel(ctx), record(change.Resource, change.Action, "failed-or-indeterminate"))
			return rollback(operationErr)
		}
		performed = append(performed, change)
		after := record(change.Resource, change.Action, "ok")
		result.Events = append(result.Events, after)
		if err = cfg.Journal.Append(ctx, after); err != nil {
			result.RequiresReconciliation = true
			return rollback(fmt.Errorf("%w: provenance confirmation: %v", ErrUnsafe, err))
		}
	}
	return result, nil
}
