package projectcontext

type PlanResumeSummary struct {
	Name              string `json:"name"`
	ContentID         string `json:"content_id"`
	PreviousPhase     string `json:"previous_phase"`
	CompletedPhases   int    `json:"completed_phases"`
	UrgentPlan        string `json:"urgent_plan"`
	SourceHeadChanged bool   `json:"source_head_changed"`
	SourceReviewed    bool   `json:"source_reviewed"`
	Reason            string `json:"reason"`
}
