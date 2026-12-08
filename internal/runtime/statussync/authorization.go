package statussync

import (
	"errors"
	"fmt"
)

type SubjectKind string

const (
	SubjectRuntimeOperator SubjectKind = "runtime_operator"
	SubjectDesktopOperator SubjectKind = "desktop_operator"
	SubjectManagedAgent    SubjectKind = "managed_agent"
)

// Grant must be constructed from an already authenticated server-side actor,
// not from request parameters. Client-provided workspace_id or target selectors
// narrow this grant; they never create rights. All fields are denied by default.
type Grant struct {
	SubjectKind   SubjectKind
	PrincipalID   string
	RunID         string
	WorkspaceIDs  []string
	TargetIDs     []TargetID
	IncludeGlobal bool
	AllTargets    bool
	// These must come from a verified, currently active managed-agent claim.
	AgentID         string
	ClaimGeneration uint64
	ClaimActive     bool
	// ClaimStillValid is a domain-owned check of current active ownership.
	// It MUST reject revocation and generation replacement at read time.
	ClaimStillValid func(agentID string, generation uint64) bool
}

type Scope struct {
	subjectKind     SubjectKind
	principalID     string
	runID           string
	workspaces      map[string]struct{}
	targets         map[TargetID]struct{}
	includeGlobal   bool
	allTargets      bool
	agentID         string
	generation      uint64
	claimStillValid func(agentID string, generation uint64) bool
}

// OperatorIdentity may be used by trusted Go operation adapters AFTER their
// transport authenticates and constructs the Scope. Managed-agent scopes are
// deliberately never promoted to operator mutation authority.
func (s Scope) OperatorIdentity(runID string) (string, error) {
	if err := s.ValidateQuery(runID, "", nil); err != nil {
		return "", err
	}
	if s.subjectKind != SubjectRuntimeOperator && s.subjectKind != SubjectDesktopOperator {
		return "", ErrNotFound
	}
	return s.principalID, nil
}

func NewScope(grant Grant) (Scope, error) {
	if !validOpaqueID(grant.PrincipalID) || !validOpaqueID(grant.RunID) {
		return Scope{}, errors.New("authenticated status principal and run are required")
	}
	switch grant.SubjectKind {
	case SubjectRuntimeOperator, SubjectDesktopOperator:
		if grant.AgentID != "" || grant.ClaimGeneration != 0 || grant.ClaimActive || grant.ClaimStillValid != nil {
			return Scope{}, errors.New("operator status scope must not contain agent claim metadata")
		}
	case SubjectManagedAgent:
		// A scoped claim is never an operator authorization. The adapter must
		// check that its source claim remains active at each read.
		if !validOpaqueID(grant.AgentID) || !grant.ClaimActive || grant.ClaimGeneration == 0 || grant.ClaimStillValid == nil ||
			grant.IncludeGlobal || grant.AllTargets || len(grant.WorkspaceIDs) != 1 {
			return Scope{}, errors.New("managed-agent status requires an active scoped claim")
		}
	default:
		return Scope{}, errors.New("unknown authenticated status principal kind")
	}
	if !grant.AllTargets && len(grant.TargetIDs) == 0 {
		return Scope{}, errors.New("status scope has no target grants")
	}
	scope := Scope{
		subjectKind: grant.SubjectKind,
		principalID: grant.PrincipalID, runID: grant.RunID,
		workspaces:    make(map[string]struct{}, len(grant.WorkspaceIDs)),
		targets:       make(map[TargetID]struct{}, len(grant.TargetIDs)),
		includeGlobal: grant.IncludeGlobal, allTargets: grant.AllTargets,
		agentID: grant.AgentID, generation: grant.ClaimGeneration, claimStillValid: grant.ClaimStillValid,
	}
	for _, workspaceID := range grant.WorkspaceIDs {
		if !validOpaqueID(workspaceID) {
			return Scope{}, errors.New("invalid authorized workspace")
		}
		scope.workspaces[workspaceID] = struct{}{}
	}
	for _, id := range grant.TargetIDs {
		if _, _, err := ParseTargetID(string(id)); err != nil {
			return Scope{}, errors.New("invalid authorized target")
		}
		scope.targets[id] = struct{}{}
	}
	if !scope.includeGlobal && len(scope.workspaces) == 0 {
		return Scope{}, errors.New("status scope has no authorized resource scope")
	}
	return scope, nil
}

// BoundTarget holds canonical ownership known to its Go domain producer. This
// metadata must not be inferred from the request's workspace_id selector.
type BoundTarget struct {
	Target      Target
	RunID       string
	WorkspaceID string // empty means global/runtime-owned
	// Agent-owned status targets require current claim identity/generation;
	// an empty AgentID is not visible to managed-agent subjects.
	AgentID         string
	ClaimGeneration uint64
}

func (s Scope) allowed(bound BoundTarget) bool {
	if s.principalID == "" || s.runID == "" || s.runID != bound.RunID {
		return false
	}
	if !s.allTargets {
		if _, ok := s.targets[bound.Target.ID]; !ok {
			return false
		}
	}
	if s.subjectKind == SubjectManagedAgent &&
		(s.agentID == "" || s.agentID != bound.AgentID || s.generation == 0 || s.generation != bound.ClaimGeneration) {
		return false
	}
	if bound.WorkspaceID == "" {
		return s.includeGlobal && !bound.Target.Kind.requiresWorkspace()
	}
	_, ok := s.workspaces[bound.WorkspaceID]
	if !ok {
		return false
	}
	if bound.Target.Kind == KindWorkspace {
		_, localKind, _ := ParseTargetID(string(bound.Target.ID))
		if localKind != KindWorkspace || string(bound.Target.ID) != "workspace:"+bound.WorkspaceID {
			return false
		}
	}
	return true
}

// ErrNotFound intentionally covers both absent and unauthorized requested
// IDs, avoiding existence or name discovery across workspace/actor boundaries.
var ErrNotFound = errors.New("status target unavailable")

// ValidateQuery rejects an invalid run, a revoked managed-agent claim,
// unauthorized workspace and malformed selectors BEFORE any owner inspection.
// Target existence is deliberately not checked until Select applies the
// canonical producer-bound ownership metadata.
func (s Scope) ValidateQuery(runID, workspaceFilter string, requested []TargetID) error {
	if s.principalID == "" || s.runID == "" || runID != s.runID {
		return errors.New("status run changed or scope is invalid")
	}
	if s.subjectKind == SubjectManagedAgent &&
		(s.claimStillValid == nil || !s.claimStillValid(s.agentID, s.generation)) {
		return ErrNotFound
	}
	if workspaceFilter != "" {
		if !validOpaqueID(workspaceFilter) {
			return ErrNotFound
		}
		if _, ok := s.workspaces[workspaceFilter]; !ok {
			return ErrNotFound
		}
	}
	if len(requested) > 100 {
		return errors.New("too many status target selectors")
	}
	wanted := make(map[TargetID]struct{}, len(requested))
	for _, id := range requested {
		if _, _, err := ParseTargetID(string(id)); err != nil {
			return errors.New("invalid status target selector")
		}
		if _, exists := wanted[id]; exists {
			return errors.New("duplicate status target selector")
		}
		wanted[id] = struct{}{}
	}
	return nil
}

// Select returns only objects visible to the authenticated scope. The optional
// workspace filter narrows visibility; it cannot widen authorization. A
// requested target that is absent or forbidden returns the SAME generic error.
func (s Scope) Select(runID, workspaceFilter string, requested []TargetID, candidates []BoundTarget) ([]Target, error) {
	if err := s.ValidateQuery(runID, workspaceFilter, requested); err != nil {
		return nil, err
	}
	wanted := make(map[TargetID]struct{}, len(requested))
	for _, id := range requested {
		wanted[id] = struct{}{}
	}
	selected := make([]Target, 0)
	matched := make(map[TargetID]struct{}, len(requested))
	for _, bound := range candidates {
		if len(requested) > 0 {
			if _, wantedID := wanted[bound.Target.ID]; !wantedID {
				continue
			}
		}
		if workspaceFilter != "" && bound.WorkspaceID != workspaceFilter {
			continue
		}
		if !s.allowed(bound) {
			continue
		}
		if err := bound.Target.Validate(); err != nil {
			return nil, fmt.Errorf("invalid authorized status projection: %w", err)
		}
		if _, exists := matched[bound.Target.ID]; exists {
			return nil, errors.New("duplicate status projection")
		}
		matched[bound.Target.ID] = struct{}{}
		selected = append(selected, s.view(bound.Target))
	}
	if len(requested) != 0 && len(matched) != len(wanted) {
		return nil, ErrNotFound
	}
	return selected, nil
}

// GrantsTarget reports whether this authenticated scope covers the target
// ID in this run. It is a pre-owner gate for mutation adapters; the owner
// still performs the producer-bound workspace/ownership selection.
func (s Scope) GrantsTarget(runID string, id TargetID) bool {
	if s.principalID == "" || s.runID == "" || runID != s.runID {
		return false
	}
	if _, _, err := ParseTargetID(string(id)); err != nil {
		return false
	}
	if s.allTargets {
		return true
	}
	_, ok := s.targets[id]
	return ok
}

// view clones a target for this scope. Source-side action eligibility is an
// upper bound that only operator subjects may keep; managed agents never
// receive mutation authority through status projection.
func (s Scope) view(target Target) Target {
	clone := cloneTarget(target)
	if s.subjectKind != SubjectRuntimeOperator && s.subjectKind != SubjectDesktopOperator {
		for i := range clone.Actions {
			clone.Actions[i].Allowed = false
		}
	}
	return clone
}

func cloneTarget(target Target) Target {
	if target.Enabled != nil {
		value := *target.Enabled
		target.Enabled = &value
	}
	if target.Configured != nil {
		value := *target.Configured
		target.Configured = &value
	}
	if target.Details != nil {
		details := make(map[string]int64, len(target.Details))
		for key, value := range target.Details {
			details[key] = value
		}
		target.Details = details
	}
	target.Actions = append([]Eligibility(nil), target.Actions...)
	return target
}
