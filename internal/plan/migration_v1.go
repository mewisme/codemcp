package plan

import (
	"fmt"
	"regexp"
	"strings"
)

type MigrationParityReport struct {
	SourcePhases             int           `json:"source_phases"`
	SourceCompletedPhases    int           `json:"source_completed_phases"`
	SourceTasks              int           `json:"source_tasks"`
	SourceCompletedTasks     int           `json:"source_completed_tasks"`
	SourceTerminalGates      int           `json:"source_terminal_gates"`
	SourceCompletedGates     int           `json:"source_completed_gates"`
	BodyAcceptanceCriteria   int           `json:"body_acceptance_criteria"`
	Ambiguities              []string      `json:"ambiguities,omitempty"`
	Blockers                 []string      `json:"blockers,omitempty"`
	SourceStatus             Status        `json:"source_status"`
	ResultStatus             Status        `json:"result_status,omitempty"`
	SourceNextPhase          string        `json:"source_next_phase,omitempty"`
	ResultNextPhase          string        `json:"result_next_phase,omitempty"`
	ResultNextTask           string        `json:"result_next_task,omitempty"`
	SourceTerminalAcceptance bool          `json:"source_terminal_acceptance"`
	ResultTerminalAcceptance bool          `json:"result_terminal_acceptance"`
	EffectivePriority        PlanPriority  `json:"effective_priority"`
	ExecutionMode            ExecutionMode `json:"execution_mode"`
	SchedulingAssumptions    []string      `json:"scheduling_assumptions"`
}

var migrationCheckboxLike = regexp.MustCompile(`^\s*[-*+]\s*\[[^]]*\]`)
var migrationOrderedLike = regexp.MustCompile(`^\s*[-*+]\s*\[[^]]*\]\s*Phase\s`)

func ConvertLegacyPlan(source Document, name, worktree string) (PlanTree, string, MigrationParityReport, error) {
	report := MigrationParityReport{
		SourcePhases: len(source.phases), SourceCompletedPhases: source.completedPhaseCount,
		SourceStatus: source.status, SourceTerminalAcceptance: source.terminalAcceptanceComplete,
		EffectivePriority: PriorityP2, ExecutionMode: ExecutionPhaseByPhase,
		SchedulingAssumptions: []string{"Legacy plans have no typed priority, hold or dependency policy; effective p2 and enabled availability are assumed without inferring metadata from prose."},
	}
	if next, found := source.NextPhase(); found {
		report.SourceNextPhase = next.ID
	}
	block := func(message string) {
		report.Blockers = append(report.Blockers, message)
	}
	if len(source.rendered) == 0 {
		block("source must be a parsed V1 document")
	}
	if err := ValidateName(name); err != nil {
		block(err.Error())
	}
	if err := ValidateWorktreeID(worktree); err != nil {
		block(err.Error())
	}
	if len(report.Blockers) > 0 {
		return PlanTree{}, "", report, fmt.Errorf("legacy conversion blocked: %s", strings.Join(report.Blockers, "; "))
	}

	tree := PlanTree{
		Name: name, Title: source.title, Worktree: worktree,
		Execution:  ExecutionPolicy{Mode: ExecutionPhaseByPhase},
		Scheduling: PlanScheduling{Priority: PriorityP2},
	}
	content := strings.Split(source.planContent, "\n")
	structural, err := structuralLines(source.planContent, "plan_content")
	if err != nil {
		block(err.Error())
		return PlanTree{}, "", report, fmt.Errorf("legacy conversion blocked: %s", strings.Join(report.Blockers, "; "))
	}
	active := make(map[int]bool, len(structural))
	for _, line := range structural {
		active[line.Index] = true
	}
	var details []string
	var prose []string
	var sectionTitle string
	var sectionKind string
	sectionTitleEmitted := false
	var current *TreePhase
	flushProse := func() {
		value := strings.TrimSpace(strings.Join(prose, "\n"))
		if sectionTitle != "" && !sectionTitleEmitted {
			details = append(details, sectionTitle)
			sectionTitleEmitted = true
		}
		if value != "" {
			if sectionKind == "overview" {
				tree.Overview = strings.TrimSpace(tree.Overview + "\n\n" + value)
			} else if sectionKind == "phase" && current != nil {
				details = append(details, "**Context for "+current.Title+"**\n\n"+value)
			} else {
				details = append(details, value)
			}
		}
		prose = nil
	}
	for i, raw := range content {
		if !active[i] {
			prose = append(prose, raw)
			continue
		}
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(raw, "# ") && i == 0 {
			continue
		}
		if strings.HasPrefix(raw, "## Phase ") {
			flushProse()
			phase, parseErr := parsePhaseHeading(raw, "plan_content", i+1)
			if parseErr != nil {
				block(parseErr.Error())
				continue
			}
			tree.Phases = append(tree.Phases, TreePhase{ID: phase.ID, Title: phase.Title})
			current = &tree.Phases[len(tree.Phases)-1]
			sectionKind, sectionTitle = "phase", ""
			sectionTitleEmitted = false
			continue
		}
		if strings.HasPrefix(raw, "## ") {
			flushProse()
			current = nil
			title := strings.TrimSpace(strings.TrimPrefix(raw, "## "))
			switch title {
			case "Acceptance":
				sectionKind, sectionTitle = "acceptance", "## Completion criteria"
			case "Goal", "Overview":
				sectionKind, sectionTitle = "overview", ""
			default:
				sectionKind, sectionTitle = "details", raw
			}
			sectionTitleEmitted = false
			continue
		}
		if strings.HasPrefix(raw, "### ") {
			flushProse()
			sectionTitle = raw
			sectionTitleEmitted = false
			if sectionKind == "phase" {
				sectionKind = "details"
			}
			continue
		}
		if migrationCheckboxLike.MatchString(raw) {
			done, title, ok := parseTaskPrefix(strings.TrimLeft(raw, " \t"))
			if !ok || title == "" {
				report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("line %d: ambiguous checkbox syntax or empty label", i+1))
				continue
			}
			if current != nil {
				flushProse()
				report.SourceTasks++
				status := TaskPending
				if done {
					status = TaskCompleted
					report.SourceCompletedTasks++
				}
				current.Tasks = append(current.Tasks, TreeTask{ID: fmt.Sprintf("%s.%d", current.ID, len(current.Tasks)+1), Title: title, Status: status})
			} else if sectionKind == "acceptance" {
				report.BodyAcceptanceCriteria++
				if done {
					report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("line %d: completed body acceptance is not proven equivalent to a terminal gate", i+1))
				}
				prose = append(prose, "- "+title)
			} else {
				report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("line %d: checkbox outside a phase; cannot identify task owner", i+1))
			}
			continue
		}
		if line != "" && sectionKind == "phase" && current != nil && strings.HasPrefix(line, "- ") {
			prose = append(prose, raw)
			continue
		}
		prose = append(prose, raw)
	}
	flushProse()
	if len(tree.Phases) != len(source.phases) {
		block("source phase identities could not be mapped exactly")
	}
	for i := range tree.Phases {
		if i >= len(source.phases) {
			break
		}
		phase := &tree.Phases[i]
		if phase.ID != source.phases[i].ID || phase.Title != source.phases[i].Title {
			block(fmt.Sprintf("phase %d identity or order differs from source", i+1))
		}
		if len(phase.Tasks) == 0 {
			block(fmt.Sprintf("phase %s has no unambiguous tasks", phase.ID))
		}
		for j := range phase.Tasks {
			if len([]rune(phase.Tasks[j].Title)) > MaxPhaseTitleRunes {
				block(fmt.Sprintf("phase %s task %d title exceeds V2 limit", phase.ID, j+1))
			}
		}
		done := len(phase.Tasks) > 0
		for _, task := range phase.Tasks {
			done = done && task.Status == TaskCompleted
		}
		if done != source.phases[i].Completed {
			block(fmt.Sprintf("phase %s completion differs from source", phase.ID))
		}
	}
	order := strings.Split(source.implementationOrder, "\n")
	orderStructural, err := structuralLines(source.implementationOrder, "implementation_order")
	if err != nil {
		block(err.Error())
	}
	activeOrder := map[int]bool{}
	for _, line := range orderStructural {
		activeOrder[line.Index] = true
	}
	orderSection := ""
	var orderProse []string
	flushOrder := func() {
		text := strings.TrimSpace(strings.Join(orderProse, "\n"))
		if text != "" {
			switch orderSection {
			case "Execution rules":
				details = append(details, "## Operating guidance\n\n"+text)
			case "Why this order":
				details = append(details, "## Sequencing rationale\n\n"+text)
			case "Terminal acceptance":
				details = append(details, "## Release criteria context\n\n"+text)
			}
		}
		orderProse = nil
	}
	for i, raw := range order {
		if !activeOrder[i] {
			orderProse = append(orderProse, raw)
			continue
		}
		if strings.HasPrefix(raw, "## ") {
			flushOrder()
			orderSection = strings.TrimPrefix(raw, "## ")
			continue
		}
		if orderSection == "Ordered phases" {
			if strings.TrimSpace(raw) != "" && !migrationOrderedLike.MatchString(raw) {
				report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("implementation-order line %d: unexpected ordered-phase content", i+1))
			}
			continue
		}
		if orderSection == "Terminal acceptance" && migrationCheckboxLike.MatchString(raw) {
			done, title, ok := parseTaskPrefix(strings.TrimLeft(raw, " \t"))
			if !ok || title == "" {
				report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("implementation-order line %d: ambiguous terminal acceptance", i+1))
				continue
			}
			status := TaskPending
			if done {
				status = TaskCompleted
				report.SourceCompletedGates++
			}
			report.SourceTerminalGates++
			tree.Acceptance = append(tree.Acceptance, TreeAcceptance{ID: fmt.Sprintf("A%d", len(tree.Acceptance)+1), Title: title, Status: status})
			continue
		}
		if migrationCheckboxLike.MatchString(raw) {
			report.Ambiguities = append(report.Ambiguities, fmt.Sprintf("implementation-order line %d: unexpected checkbox", i+1))
			continue
		}
		orderProse = append(orderProse, raw)
	}
	flushOrder()
	if report.SourceTerminalGates == 0 {
		block("terminal acceptance has no unambiguous gates")
	}
	if report.SourceTerminalAcceptance != (report.SourceTerminalGates > 0 && report.SourceCompletedGates == report.SourceTerminalGates) {
		block("terminal acceptance completion differs from source")
	}
	if strings.TrimSpace(tree.Overview) == "" {
		tree.Overview = "Legacy plan requirements and migration-preserved completion state."
	}
	if len(details) == 0 {
		details = append(details, "## Domain requirements\n\n"+tree.Overview)
	}
	detailText := strings.Join(details, "\n\n")
	if len(report.Ambiguities) > 0 {
		block("ambiguous legacy checkbox or ordered content requires manual resolution")
	}
	if len(report.Blockers) == 0 {
		if err := tree.Validate(); err != nil {
			block(err.Error())
		}
	}
	if len(report.Blockers) == 0 {
		if _, err := NewV2CanonicalDocument(tree, detailText); err != nil {
			block(err.Error())
		}
	}
	if len(report.Blockers) == 0 {
		report.ResultStatus = tree.DerivedV2Status()
		report.ResultTerminalAcceptance = !hasIncompleteAcceptance(tree.Acceptance)
		report.ResultNextPhase = tree.DerivedV2Progress().NextPhaseID
		report.ResultNextTask = tree.DerivedV2Progress().NextTaskID
		if report.ResultStatus != report.SourceStatus || report.ResultTerminalAcceptance != report.SourceTerminalAcceptance ||
			report.ResultNextPhase != report.SourceNextPhase || tree.DerivedV2Progress().CompletedPhases != report.SourceCompletedPhases {
			block("V2 status, completed phases, next phase, or terminal acceptance differs from V1")
		}
	}
	if len(report.Blockers) > 0 {
		return PlanTree{}, "", report, fmt.Errorf("legacy conversion blocked: %s", strings.Join(report.Blockers, "; "))
	}
	return tree, detailText, report, nil
}
