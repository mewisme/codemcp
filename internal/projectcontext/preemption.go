package projectcontext

import (
	"fmt"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

type PhasePreemption struct {
	Incumbent             string `json:"incumbent"`
	UrgentPlan            string `json:"urgent_plan,omitempty"`
	UrgentContentID       string `json:"urgent_content_id,omitempty"`
	RequiredAtBoundary    bool   `json:"required_at_boundary"`
	AwaitingAgentComplete bool   `json:"awaiting_agent_complete"`
	Reason                string `json:"reason"`
}

func AssessPhasePreemption(preview PlanQueuePreview, incumbentName string, closed bool) (PhasePreemption, error) {
	decision := PhasePreemption{Incumbent: incumbentName, Reason: "No higher-priority eligible urgent plan requires a handoff."}
	if !preview.ScanComplete || preview.DiagnosticCount != 0 {
		return decision, fmt.Errorf("preemption cannot be evaluated from an incomplete canonical queue")
	}
	var incumbent *PlanQueueCandidate
	for index := range preview.Candidates {
		if preview.Candidates[index].Name == incumbentName {
			incumbent = &preview.Candidates[index]
			break
		}
	}
	priority, preemption := plandoc.PlanPriority(""), plandoc.PlanPreemption("")
	if incumbent != nil {
		priority, preemption = incumbent.EffectivePriority, incumbent.Preemption
	} else if preview.Focus != nil && preview.Focus.Name == incumbentName && preview.Focus.Status == plandoc.StatusCompleted {
		policy := preview.Focus.Scheduling.Effective()
		priority, preemption = policy.Priority, policy.Preemption
	} else {
		return decision, fmt.Errorf("incumbent canonical plan is missing from the current queue")
	}
	if priority == plandoc.PriorityP0 {
		return decision, nil
	}
	for _, candidate := range preview.Candidates {
		if candidate.Name == incumbentName || !candidate.Eligible || candidate.EffectivePriority != plandoc.PriorityP0 {
			continue
		}
		decision.UrgentPlan = candidate.Name
		decision.UrgentContentID = candidate.ContentID
		decision.RequiredAtBoundary = true
		decision.AwaitingAgentComplete = closed
		if closed {
			decision.Reason = "Verified phase closure requires agent_complete and a safe source handoff before urgent p0 admission; until_timeout cannot continue."
		} else {
			decision.Reason = "Urgent p0 is ready; retain current phase ownership until its verified safe terminal boundary."
		}
		if preemption == plandoc.PreemptionManualOnly {
			decision.Reason += " Incumbent requires explicit manual handoff review."
		}
		return decision, nil
	}
	return decision, nil
}

func EnforceUrgentFirst(preview PlanQueuePreview, selectedName string) error {
	if !preview.ScanComplete || !preview.AdmissionAllowed {
		return fmt.Errorf("canonical queue is not safe for new admission")
	}
	var target *PlanQueueCandidate
	for i := range preview.Candidates {
		if preview.Candidates[i].Name == selectedName {
			target = &preview.Candidates[i]
			break
		}
	}
	if target == nil || !target.Eligible {
		return fmt.Errorf("selected plan is not an eligible canonical candidate")
	}
	if target.EffectivePriority == plandoc.PriorityP0 {
		return nil
	}
	for _, c := range preview.Candidates {
		if c.Eligible && c.EffectivePriority == plandoc.PriorityP0 {
			return fmt.Errorf("urgent p0 plan %q must be admitted before lower-priority %q", c.Name, selectedName)
		}
	}
	return nil
}
