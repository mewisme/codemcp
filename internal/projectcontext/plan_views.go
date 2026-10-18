package projectcontext

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"unicode/utf8"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

const (
	MaxPlanOverviewBytes       = 240
	MaxSelectedPlanTreeBytes   = 16 << 10
	MaxSelectedPlanTreeTasks   = 96
	MaxSelectedPlanTreePhases  = 32
	MaxSelectedPlanDetailBytes = 4 << 10
)

type PlanTreeTaskSummary struct {
	ID            string            `json:"id"`
	Title         string            `json:"title"`
	ContentRef    string            `json:"content_ref,omitempty"`
	Status        plandoc.TaskState `json:"status"`
	BlockedReason string            `json:"blocked_reason,omitempty"`
	DetailsRef    string            `json:"details_ref,omitempty"`
}

type PlanTreeAcceptanceSummary struct {
	ID            string            `json:"id"`
	Title         string            `json:"title"`
	ContentRef    string            `json:"content_ref,omitempty"`
	Status        plandoc.TaskState `json:"status"`
	BlockedReason string            `json:"blocked_reason,omitempty"`
}

type PlanTreePhaseSummary struct {
	ID         string                      `json:"id"`
	Title      string                      `json:"title"`
	ContentRef string                      `json:"content_ref,omitempty"`
	Status     plandoc.V2PhaseStatus       `json:"status"`
	TaskCount  int                         `json:"task_count"`
	Tasks      []PlanTreeTaskSummary       `json:"tasks"`
	Acceptance []PlanTreeAcceptanceSummary `json:"acceptance"`
}

type PlanTreeProjection struct {
	ContentID       string                      `json:"content_id"`
	ContentRef      string                      `json:"content_ref,omitempty"`
	Phases          []PlanTreePhaseSummary      `json:"phases"`
	Acceptance      []PlanTreeAcceptanceSummary `json:"acceptance"`
	TotalPhases     int                         `json:"total_phases"`
	TotalTasks      int                         `json:"total_tasks"`
	TotalAcceptance int                         `json:"total_acceptance"`
	ShownPhases     int                         `json:"shown_phases"`
	ShownTasks      int                         `json:"shown_tasks"`
	ShownAcceptance int                         `json:"shown_acceptance"`
	Truncated       bool                        `json:"truncated"`
	Bytes           int                         `json:"bytes"`
}

type PlanTaskDetail struct {
	Task          PlanTreeTaskSummary `json:"task"`
	PhaseID       string              `json:"phase_id"`
	Heading       string              `json:"heading,omitempty"`
	Content       string              `json:"content,omitempty"`
	Available     bool                `json:"available"`
	Truncated     bool                `json:"truncated"`
	OriginalBytes int                 `json:"original_bytes"`
	ContentID     string              `json:"content_id"`
}

func v2CompactSummary(summary *PlanSummary, tree plandoc.PlanTree) {
	summary.Overview, summary.OverviewTruncated = boundedUTF8(tree.Overview, MaxPlanOverviewBytes)
	for _, phase := range tree.Phases {
		summary.TotalTasks += len(phase.Tasks)
		for _, task := range phase.Tasks {
			if task.Status == plandoc.TaskCompleted {
				summary.CompletedTasks++
			}
			if task.Status == plandoc.TaskBlocked {
				summary.BlockedTasks++
			}
		}
		summary.TotalAcceptance += len(phase.Acceptance)
		for _, gate := range phase.Acceptance {
			if gate.Status == plandoc.TaskCompleted {
				summary.CompletedAcceptance++
			}
		}
	}
	summary.TotalAcceptance += len(tree.Acceptance)
	for _, gate := range tree.Acceptance {
		if gate.Status == plandoc.TaskCompleted {
			summary.CompletedAcceptance++
		}
	}
}

func boundedUTF8(value string, limit int) (string, bool) {
	if len(value) <= limit {
		return value, false
	}
	end := limit
	for end > 0 && !utf8.RuneStart(value[end]) {
		end--
	}
	return value[:end], true
}

func projectTask(task plandoc.TreeTask) PlanTreeTaskSummary {
	return PlanTreeTaskSummary{
		ID: task.ID, Title: task.Title, ContentRef: task.ContentRef, Status: task.Status,
		BlockedReason: task.BlockedReason, DetailsRef: task.DetailsRef,
	}
}

func projectAcceptance(gate plandoc.TreeAcceptance) PlanTreeAcceptanceSummary {
	return PlanTreeAcceptanceSummary{
		ID: gate.ID, Title: gate.Title, ContentRef: gate.ContentRef, Status: gate.Status, BlockedReason: gate.BlockedReason,
	}
}

func projectSelectedTree(data plandoc.V2PlanData, contentID string) *PlanTreeProjection {
	tree := data.Tree
	projection := &PlanTreeProjection{
		ContentID: contentID, ContentRef: tree.ContentRef, Phases: []PlanTreePhaseSummary{},
		Acceptance: []PlanTreeAcceptanceSummary{}, TotalPhases: len(tree.Phases),
		TotalTasks: data.Progress.TotalTasks,
	}
	for _, phase := range tree.Phases {
		projection.TotalAcceptance += len(phase.Acceptance)
	}
	projection.TotalAcceptance += len(tree.Acceptance)
	fits := func() bool {
		data, _ := json.Marshal(projection)
		return len(data) <= MaxSelectedPlanTreeBytes-128
	}
	for _, phase := range tree.Phases {
		if projection.ShownPhases == MaxSelectedPlanTreePhases {
			projection.Truncated = true
			break
		}
		node := PlanTreePhaseSummary{
			ID: phase.ID, Title: phase.Title, ContentRef: phase.ContentRef, Status: phase.DerivedV2Status(),
			TaskCount: len(phase.Tasks), Tasks: []PlanTreeTaskSummary{},
			Acceptance: []PlanTreeAcceptanceSummary{},
		}
		projection.Phases = append(projection.Phases, node)
		projection.ShownPhases++
		if !fits() {
			projection.Phases = projection.Phases[:len(projection.Phases)-1]
			projection.ShownPhases--
			projection.Truncated = true
			break
		}
		index := len(projection.Phases) - 1
		for _, task := range phase.Tasks {
			if projection.ShownTasks == MaxSelectedPlanTreeTasks {
				projection.Truncated = true
				break
			}
			projection.Phases[index].Tasks = append(projection.Phases[index].Tasks, projectTask(task))
			projection.ShownTasks++
			if !fits() {
				projection.Phases[index].Tasks = projection.Phases[index].Tasks[:len(projection.Phases[index].Tasks)-1]
				projection.ShownTasks--
				projection.Truncated = true
				break
			}
		}
		for _, gate := range phase.Acceptance {
			projection.Phases[index].Acceptance = append(projection.Phases[index].Acceptance, projectAcceptance(gate))
			projection.ShownAcceptance++
			if !fits() {
				projection.Phases[index].Acceptance = projection.Phases[index].Acceptance[:len(projection.Phases[index].Acceptance)-1]
				projection.ShownAcceptance--
				projection.Truncated = true
				break
			}
		}
		if projection.Truncated {
			break
		}
	}
	if !projection.Truncated {
		for _, gate := range tree.Acceptance {
			projection.Acceptance = append(projection.Acceptance, projectAcceptance(gate))
			projection.ShownAcceptance++
			if !fits() {
				projection.Acceptance = projection.Acceptance[:len(projection.Acceptance)-1]
				projection.ShownAcceptance--
				projection.Truncated = true
				break
			}
		}
	}
	projection.Truncated = projection.Truncated || projection.ShownPhases != projection.TotalPhases ||
		projection.ShownTasks != projection.TotalTasks || projection.ShownAcceptance != projection.TotalAcceptance
	dataBytes, _ := json.Marshal(projection)
	projection.Bytes = len(dataBytes)
	return projection
}

func projectSelectedTask(data plandoc.V2PlanData, contentID, taskID string) (*PlanTaskDetail, error) {
	taskID = strings.TrimSpace(taskID)
	if taskID == "" {
		return nil, errors.New("plan_task_id is required")
	}
	for _, phase := range data.Tree.Phases {
		for _, task := range phase.Tasks {
			if task.ID != taskID {
				continue
			}
			result := &PlanTaskDetail{Task: projectTask(task), PhaseID: phase.ID, ContentID: contentID}
			contentRef := task.ContentRef
			if contentRef == "" {
				contentRef = task.DetailsRef
			}
			if contentRef == "" {
				return result, nil
			}
			for _, section := range data.DetailSections {
				if section.Ref != contentRef {
					continue
				}
				result.Heading = section.Heading
				result.OriginalBytes = len(section.Content)
				result.Content, result.Truncated = boundedUTF8(section.Content, MaxSelectedPlanDetailBytes)
				result.Available = true
				return result, nil
			}
			return nil, fmt.Errorf("semantic details for task %q could not be resolved", taskID)
		}
	}
	return nil, fmt.Errorf("plan task %q does not exist", taskID)
}

func loadSelectedPlanViews(root *os.Root, filename string, summary PlanSummary, requestedTaskID string) (*PlanTreeProjection, *PlanTaskDetail, error) {
	document, err := readPlanDocument(root, filename)
	if err != nil {
		return nil, nil, err
	}
	if document.ContentID() != summary.ContentID {
		return nil, nil, errors.New("selected plan revision changed during context scan")
	}
	if _, err := document.WithArtifactMetadata(summary.Name, summary.Metadata.Worktree); err != nil {
		return nil, nil, errors.New("selected plan scope changed during context scan")
	}
	if document.SchemaVersion() != plandoc.V2SchemaVersion {
		if requestedTaskID != "" {
			return nil, nil, errors.New("plan_task_id requires a V2 plan")
		}
		return nil, nil, nil
	}
	data, err := plandoc.ParseV2Frontmatter(document.Render(), summary.Name, summary.Metadata.Worktree)
	if err != nil {
		return nil, nil, err
	}
	tree := projectSelectedTree(data, summary.ContentID)
	if requestedTaskID == "" {
		return tree, nil, nil
	}
	task, err := projectSelectedTask(data, summary.ContentID, requestedTaskID)
	if err != nil {
		return nil, nil, err
	}
	return tree, task, nil
}
