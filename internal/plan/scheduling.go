package plan

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	MaxPlanDependencies      = 32
	MaxSchedulingReasonRunes = 240
)

type PlanPriority string

const (
	PriorityP0 PlanPriority = "p0"
	PriorityP1 PlanPriority = "p1"
	PriorityP2 PlanPriority = "p2"
	PriorityP3 PlanPriority = "p3"
)

type PlanAvailability string

const (
	AvailabilityEnabled PlanAvailability = "enabled"
	AvailabilityOnHold  PlanAvailability = "on_hold"
)

type PlanPreemption string

const (
	PreemptionAfterPhase PlanPreemption = "after_phase"
	PreemptionManualOnly PlanPreemption = "manual_only"
)

type PlanScheduling struct {
	Priority       PlanPriority     `json:"priority,omitempty" yaml:"priority,omitempty"`
	PriorityReason string           `json:"priority_reason,omitempty" yaml:"priority_reason,omitempty"`
	Availability   PlanAvailability `json:"availability,omitempty" yaml:"availability,omitempty"`
	HoldReason     string           `json:"hold_reason,omitempty" yaml:"hold_reason,omitempty"`
	DependsOn      []string         `json:"depends_on,omitempty" yaml:"depends_on,omitempty"`
	Preemption     PlanPreemption   `json:"preemption,omitempty" yaml:"preemption,omitempty"`
}

func (s PlanScheduling) IsExplicit() bool {
	return s.Priority != "" || s.PriorityReason != "" || s.Availability != "" ||
		s.HoldReason != "" || len(s.DependsOn) > 0 || s.Preemption != ""
}

func (s PlanScheduling) Effective() PlanScheduling {
	if s.Priority == "" {
		s.Priority = PriorityP2
	}
	if s.Availability == "" {
		s.Availability = AvailabilityEnabled
	}
	if s.Preemption == "" {
		s.Preemption = PreemptionAfterPhase
	}
	return s
}

func (s PlanScheduling) Fingerprint() string {
	encoded, _ := json.Marshal(s.Effective())
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func (s PlanScheduling) Validate(name string) error {
	s = s.Effective()
	switch s.Priority {
	case PriorityP0, PriorityP1, PriorityP2, PriorityP3:
	default:
		return validationError(ErrorInvalidFormat, "scheduling.priority", 0, "priority must be p0, p1, p2 or p3")
	}
	switch s.Availability {
	case AvailabilityEnabled, AvailabilityOnHold:
	default:
		return validationError(ErrorInvalidFormat, "scheduling.availability", 0, "availability must be enabled or on_hold")
	}
	switch s.Preemption {
	case PreemptionAfterPhase, PreemptionManualOnly:
	default:
		return validationError(ErrorInvalidFormat, "scheduling.preemption", 0, "preemption must be after_phase or manual_only")
	}
	for _, value := range []struct{ field, text string }{
		{"priority_reason", s.PriorityReason},
		{"hold_reason", s.HoldReason},
	} {
		if value.text != "" && (!utf8.ValidString(value.text) || strings.TrimSpace(value.text) != value.text ||
			utf8.RuneCountInString(value.text) > MaxSchedulingReasonRunes) {
			return validationError(ErrorInvalidFormat, "scheduling."+value.field, 0, "reason must be trimmed UTF-8 and within the length limit")
		}
	}
	if s.Availability == AvailabilityOnHold && s.HoldReason == "" {
		return validationError(ErrorInvalidFormat, "scheduling.hold_reason", 0, "held plans require an explicit hold reason")
	}
	if s.Availability == AvailabilityEnabled && s.HoldReason != "" {
		return validationError(ErrorInvalidFormat, "scheduling.hold_reason", 0, "enabled plans cannot retain hold reason")
	}
	if len(s.DependsOn) > MaxPlanDependencies {
		return validationError(ErrorTooLarge, "scheduling.depends_on", 0, fmt.Sprintf("at most %d hard dependencies allowed", MaxPlanDependencies))
	}
	seen := make(map[string]bool, len(s.DependsOn))
	for index, dependency := range s.DependsOn {
		if err := ValidateName(dependency); err != nil {
			return validationError(ErrorInvalidFormat, fmt.Sprintf("scheduling.depends_on[%d]", index), 0, "dependency must be an exact canonical plan name")
		}
		if dependency == name || seen[dependency] {
			return validationError(ErrorInvalidFormat, fmt.Sprintf("scheduling.depends_on[%d]", index), 0, "self and duplicate dependencies are forbidden")
		}
		seen[dependency] = true
	}
	return nil
}

func ValidateSchedulingUpdate(previous, next PlanTree) error {
	if !slices.Equal(previous.Scheduling.DependsOn, next.Scheduling.DependsOn) {
		for _, phase := range previous.Phases {
			for _, task := range phase.Tasks {
				if task.Status != TaskPending {
					return validationError(ErrorStateRegression, "scheduling.depends_on", 0, "hard prerequisites cannot be rewritten after plan execution starts")
				}
			}
			for _, gate := range phase.Acceptance {
				if gate.Status != TaskPending {
					return validationError(ErrorStateRegression, "scheduling.depends_on", 0, "hard prerequisites cannot be rewritten after phase acceptance starts")
				}
			}
		}
	}
	return nil
}
