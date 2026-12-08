// Package statussync defines the authenticated, read-only runtime status wire
// contract. Domain owners and lifecycle actions remain in their current
// packages. No status endpoint or registry is installed by this package.
package statussync

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// SchemaVersion is the first, as-yet-unreleased sync-status wire baseline.
const SchemaVersion = 1

type Kind string

const (
	KindRuntime     Kind = "runtime"
	KindService     Kind = "service"
	KindUpstream    Kind = "upstream"
	KindIntegration Kind = "integration"
	KindAgent       Kind = "agent"
	KindApproval    Kind = "approval"
	KindExecution   Kind = "execution"
	KindProcess     Kind = "process"
	KindWorkspace   Kind = "workspace"
	KindDesktop     Kind = "desktop"
)

type TargetID string

func ParseTargetID(raw string) (TargetID, Kind, error) {
	if raw == string(KindRuntime) {
		return TargetID(raw), KindRuntime, nil
	}
	prefix, local, found := strings.Cut(raw, ":")
	kind := Kind(prefix)
	if !found || kind == KindRuntime || !kind.valid() || !validOpaqueID(local) {
		return "", "", errors.New("invalid status target ID")
	}
	return TargetID(raw), kind, nil
}

func MakeTargetID(kind Kind, local string) (TargetID, error) {
	if kind == KindRuntime {
		if local != "" {
			return "", errors.New("runtime target cannot have a local ID")
		}
		return TargetID(KindRuntime), nil
	}
	if !kind.valid() || !validOpaqueID(local) {
		return "", errors.New("invalid status target ID")
	}
	return TargetID(string(kind) + ":" + local), nil
}

func (k Kind) valid() bool {
	switch k {
	case KindRuntime, KindService, KindUpstream, KindIntegration, KindAgent, KindApproval, KindExecution, KindProcess, KindWorkspace, KindDesktop:
		return true
	default:
		return false
	}
}

func (k Kind) requiresWorkspace() bool {
	switch k {
	case KindAgent, KindApproval, KindExecution, KindProcess, KindWorkspace:
		return true
	default:
		return false
	}
}

// IDs are treated as opaque. Colons within a local ID are intentionally valid,
// e.g. upstream:alpha:beta. Reject whitespace, path-like/control characters,
// huge selectors and invalid UTF-8, but do not infer authorization from names.
func validOpaqueID(value string) bool {
	if value == "" || len(value) > 256 || !utf8.ValidString(value) || strings.Contains(value, "..") {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) || r == '/' || r == '\\' || r == '?' || r == '#' || r == '%' || r == '\x00' {
			return false
		}
	}
	return true
}

type Phase string

const (
	PhaseUnknown     Phase = "unknown"
	PhaseStopped     Phase = "stopped"
	PhaseStarting    Phase = "starting"
	PhaseRunning     Phase = "running"
	PhaseReady       Phase = "ready"
	PhaseStopping    Phase = "stopping"
	PhaseFailed      Phase = "failed"
	PhaseUnsupported Phase = "unsupported"
)

type Health string

const (
	HealthUnknown     Health = "unknown"
	HealthHealthy     Health = "healthy"
	HealthDegraded    Health = "degraded"
	HealthUnhealthy   Health = "unhealthy"
	HealthDisabled    Health = "disabled"
	HealthUnsupported Health = "unsupported"
)

type Action string

const (
	ActionRestart   Action = "restart"
	ActionReconnect Action = "reconnect"
	ActionRefresh   Action = "refresh"
	ActionReset     Action = "reset"
)

type Eligibility struct {
	Action    Action `json:"action"`
	Supported bool   `json:"supported"`
	Allowed   bool   `json:"allowed"`
}

// Target is a sanitized projection, never a domain model or authorization
// source. Free-form logs, errors, prompts and results are intentionally absent.
// An absent Enabled/Configured value means unknown, not false.
type Target struct {
	ID            TargetID         `json:"id"`
	Kind          Kind             `json:"kind"`
	Owner         string           `json:"owner"`
	Phase         Phase            `json:"phase"`
	Health        Health           `json:"health"`
	Ready         bool             `json:"ready"`
	Enabled       *bool            `json:"enabled"`
	Configured    *bool            `json:"configured"`
	Generation    uint64           `json:"generation"`
	Revision      uint64           `json:"revision"`
	ObservedAt    time.Time        `json:"observed_at"`
	Stale         bool             `json:"stale"`
	ReasonCode    string           `json:"reason_code,omitempty"`
	OperationID   string           `json:"operation_id,omitempty"`
	OperationStep string           `json:"operation_step,omitempty"`
	Details       map[string]int64 `json:"details,omitempty"`
	Actions       []Eligibility    `json:"actions,omitempty"`
}

// Only enumerated error and detail codes may cross the status wire. Arbitrary
// owner errors and maps cannot be safely included in compact shared status.
var allowedReasonCodes = map[string]bool{
	"": true, "unknown": true, "disabled": true, "unconfigured": true,
	"unsupported": true, "unavailable": true, "not_ready": true,
	"timeout": true, "start_failed": true, "stop_failed": true,
	"registration_failed": true, "worker_start_failed": true,
	"restart_failed": true, "dependency_unavailable": true,
	"stale": true, "cancelled": true, "reconciling": true,
}

var allowedDetailCodes = map[string]bool{
	"active_count": true, "pending_count": true, "failed_count": true,
	"restart_count": true, "poll_failures": true, "http_status": true,
	"retry_count": true, "process_count": true,
	"event_sequence": true, "capacity": true, "profile_ready": true,
}

func (t Target) Validate() error {
	id, kind, err := ParseTargetID(string(t.ID))
	if err != nil || id != t.ID || kind != t.Kind {
		return errors.New("invalid status target identity")
	}
	if !validOpaqueID(t.Owner) || t.Phase == "" || t.Health == "" || !validPhase(t.Phase) || !validHealth(t.Health) {
		return errors.New("invalid status target state")
	}
	if t.ObservedAt.IsZero() || t.ObservedAt.Location() != time.UTC {
		return errors.New("status observation must use a nonzero UTC timestamp")
	}
	if !allowedReasonCodes[t.ReasonCode] || (t.Ready && (t.Stale || t.Health != HealthHealthy || t.Phase != PhaseReady)) {
		return errors.New("inconsistent or unsafe status target health")
	}
	if t.Ready && ((t.Enabled != nil && !*t.Enabled) || (t.Configured != nil && !*t.Configured)) {
		return errors.New("disabled or unconfigured status target cannot be ready")
	}
	if t.OperationID != "" && !validOpaqueID(t.OperationID) {
		return errors.New("invalid status operation ID")
	}
	if t.OperationStep != "" {
		switch t.OperationStep {
		case "accepted", "preflight", "draining", "replacing", "verifying", "ready", "degraded", "failed", "cancelled":
		default:
			return errors.New("invalid status operation step")
		}
		if t.OperationID == "" {
			return errors.New("operation progress requires an operation ID")
		}
	}
	for key, value := range t.Details {
		if !allowedDetailCodes[key] || value < 0 {
			return errors.New("unsafe status detail")
		}
	}
	seen := make(map[Action]bool, len(t.Actions))
	for _, action := range t.Actions {
		if seen[action.Action] || !validAction(action.Action) || (action.Allowed && !action.Supported) {
			return errors.New("invalid status action eligibility")
		}
		seen[action.Action] = true
	}
	return nil
}

func validPhase(p Phase) bool {
	switch p {
	case PhaseUnknown, PhaseStopped, PhaseStarting, PhaseRunning, PhaseReady, PhaseStopping, PhaseFailed, PhaseUnsupported:
		return true
	}
	return false
}

func validHealth(h Health) bool {
	switch h {
	case HealthUnknown, HealthHealthy, HealthDegraded, HealthUnhealthy, HealthDisabled, HealthUnsupported:
		return true
	}
	return false
}

func validAction(a Action) bool {
	switch a {
	case ActionRestart, ActionReconnect, ActionRefresh, ActionReset:
		return true
	}
	return false
}

type Mode string

const (
	ModeFull  Mode = "full"
	ModeDelta Mode = "delta"
)

// StatusError exposes only machine-readable safe codes, never raw messages or
// unauthorized target IDs. Unknown target and forbidden target are equivalent.
type StatusError struct {
	Code string `json:"code"`
}

type Response struct {
	SchemaVersion  int           `json:"schema_version"`
	RunID          string        `json:"run_id"`
	Revision       uint64        `json:"revision"`
	Cursor         string        `json:"cursor"`
	Mode           Mode          `json:"mode"`
	Changed        bool          `json:"changed"`
	ResyncRequired bool          `json:"resync_required"`
	Targets        []Target      `json:"targets"`
	Removed        []TargetID    `json:"removed"`
	Errors         []StatusError `json:"errors"`
	NextPage       TargetID      `json:"next_page,omitempty"`
}

func (r Response) Validate() error {
	if r.SchemaVersion != SchemaVersion || !validOpaqueID(r.RunID) || (r.Mode != ModeFull && r.Mode != ModeDelta) ||
		!validOpaqueID(r.Cursor) || r.Targets == nil || r.Removed == nil || r.Errors == nil {
		return errors.New("invalid sync status response envelope")
	}
	if r.NextPage != "" {
		if _, _, err := ParseTargetID(string(r.NextPage)); err != nil || r.Mode != ModeFull || len(r.Targets) == 0 || r.Targets[len(r.Targets)-1].ID != r.NextPage {
			return errors.New("invalid status pagination boundary")
		}
	}
	if (r.Mode == ModeDelta && r.ResyncRequired) || (r.Mode == ModeFull && len(r.Removed) != 0) ||
		(!r.Changed && (len(r.Targets) != 0 || len(r.Removed) != 0)) ||
		(r.Mode == ModeDelta && r.Changed && len(r.Targets) == 0 && len(r.Removed) == 0) {
		return errors.New("inconsistent sync status snapshot envelope")
	}
	seen := make(map[TargetID]struct{}, len(r.Targets)+len(r.Removed))
	for _, target := range r.Targets {
		if err := target.Validate(); err != nil {
			return err
		}
		if target.Revision > r.Revision {
			return errors.New("target revision exceeds status snapshot revision")
		}
		if _, exists := seen[target.ID]; exists {
			return errors.New("duplicate status target")
		}
		seen[target.ID] = struct{}{}
	}
	for _, removed := range r.Removed {
		if _, _, err := ParseTargetID(string(removed)); err != nil {
			return fmt.Errorf("invalid removed status target: %w", err)
		}
		if _, exists := seen[removed]; exists {
			return errors.New("status target appears more than once")
		}
		seen[removed] = struct{}{}
	}
	for _, item := range r.Errors {
		if item.Code != "unavailable" && item.Code != "resync_required" && item.Code != "timeout" {
			return errors.New("unsafe status error code")
		}
	}
	return nil
}
