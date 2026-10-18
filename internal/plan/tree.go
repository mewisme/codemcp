package plan

import (
	"fmt"
	"reflect"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	MaxTreeTasksPerPhase = 512
	MaxTreeTasks         = 8192
	MaxTreeAcceptance    = 256
	MaxTreeTaskIDLength  = 40
	MaxTreeDetailsRef    = 128
)

var (
	treeTaskSuffixPattern = regexp.MustCompile("^[1-9][0-9]*$")
	treeAcceptancePattern = regexp.MustCompile("^A[1-9][0-9]*$")
	treeDetailsRefPattern = regexp.MustCompile("^[a-z0-9]+(?:-[a-z0-9]+)*$")
)

type ExecutionMode string

const (
	ExecutionPhaseByPhase ExecutionMode = "phase_by_phase"
	ExecutionUntilTimeout ExecutionMode = "until_timeout"
)

type ExecutionPolicy struct {
	Mode ExecutionMode `json:"mode,omitempty" yaml:"mode,omitempty"`
}

func (policy ExecutionPolicy) EffectiveMode() ExecutionMode {
	if policy.Mode == "" {
		return ExecutionPhaseByPhase
	}
	return policy.Mode
}

func (policy ExecutionPolicy) Validate() error {
	switch policy.EffectiveMode() {
	case ExecutionPhaseByPhase, ExecutionUntilTimeout:
		return nil
	default:
		return validationError(ErrorInvalidFormat, "execution.mode", 0, "unsupported execution mode")
	}
}

type TaskState string

const (
	TaskPending    TaskState = "pending"
	TaskInProgress TaskState = "in_progress"
	TaskBlocked    TaskState = "blocked"
	TaskCompleted  TaskState = "completed"
)

type TreeTask struct {
	ID            string    `json:"id" yaml:"id"`
	Title         string    `json:"title" yaml:"title,omitempty"`
	ContentRef    string    `json:"content_ref,omitempty" yaml:"content_ref,omitempty"`
	Status        TaskState `json:"status" yaml:"status"`
	BlockedReason string    `json:"blocked_reason,omitempty" yaml:"blocked_reason,omitempty"`
	DetailsRef    string    `json:"details_ref,omitempty" yaml:"details_ref,omitempty"`
	Evidence      string    `json:"evidence,omitempty" yaml:"evidence,omitempty"`
}

type TreePhase struct {
	ID         string           `json:"id" yaml:"id"`
	Title      string           `json:"title" yaml:"title"`
	ContentRef string           `json:"content_ref,omitempty" yaml:"content_ref,omitempty"`
	Tasks      []TreeTask       `json:"tasks" yaml:"tasks"`
	Acceptance []TreeAcceptance `json:"acceptance,omitempty" yaml:"acceptance,omitempty"`
}

type TreeAcceptance struct {
	ID            string    `json:"id" yaml:"id"`
	Title         string    `json:"title" yaml:"title,omitempty"`
	ContentRef    string    `json:"content_ref,omitempty" yaml:"content_ref,omitempty"`
	Status        TaskState `json:"status" yaml:"status"`
	BlockedReason string    `json:"blocked_reason,omitempty" yaml:"blocked_reason,omitempty"`
}

type PlanTree struct {
	Name       string           `json:"name" yaml:"name"`
	Title      string           `json:"title" yaml:"title"`
	Overview   string           `json:"overview" yaml:"overview"`
	ContentRef string           `json:"content_ref,omitempty" yaml:"content_ref,omitempty"`
	Worktree   string           `json:"worktree" yaml:"worktree"`
	Execution  ExecutionPolicy  `json:"execution,omitempty" yaml:"execution,omitempty"`
	Scheduling PlanScheduling   `json:"scheduling,omitempty" yaml:"scheduling,omitempty"`
	Phases     []TreePhase      `json:"phases" yaml:"phases"`
	Acceptance []TreeAcceptance `json:"acceptance" yaml:"acceptance"`
}

func (tree PlanTree) Validate() error {
	if err := ValidateName(tree.Name); err != nil {
		return err
	}
	if err := ValidateWorktreeID(tree.Worktree); err != nil {
		return validationError(ErrorInvalidFormat, "worktree", 0, "invalid worktree identity")
	}
	if err := validateTreeText(tree.Title, MaxTitleRunes, "title"); err != nil {
		return err
	}
	if err := validateTreeText(tree.Overview, MaxPlanContentBytes, "overview"); err != nil {
		return err
	}
	if err := validateTreeContentRef(tree.ContentRef, "content_ref"); err != nil {
		return err
	}
	if err := tree.Execution.Validate(); err != nil {
		return err
	}
	if err := tree.Scheduling.Validate(tree.Name); err != nil {
		return err
	}
	if len(tree.Phases) == 0 || len(tree.Phases) > MaxPhaseCount {
		return validationError(ErrorInvalidPhase, "phases", 0, "invalid number of phases")
	}
	if len(tree.Acceptance) == 0 || len(tree.Acceptance) > MaxTreeAcceptance {
		return validationError(ErrorInvalidChecklist, "acceptance", 0, "invalid number of acceptance gates")
	}
	phaseIDs := make(map[string]struct{}, len(tree.Phases))
	incompletePhase := false
	totalTasks := 0
	for index, phase := range tree.Phases {
		field := fmt.Sprintf("phases[%d]", index)
		if err := validatePhaseIdentity(phase.ID, phase.Title, field, 0); err != nil {
			return err
		}
		if err := validateTreeContentRef(phase.ContentRef, field+".content_ref"); err != nil {
			return err
		}
		if _, exists := phaseIDs[phase.ID]; exists {
			return validationError(ErrorInvalidPhase, field+".id", 0, "duplicate phase identity")
		}
		phaseIDs[phase.ID] = struct{}{}
		if len(phase.Tasks) == 0 || len(phase.Tasks) > MaxTreeTasksPerPhase {
			return validationError(ErrorInvalidChecklist, field+".tasks", 0, "invalid number of tasks")
		}
		totalTasks += len(phase.Tasks)
		if totalTasks > MaxTreeTasks {
			return validationError(ErrorTooLarge, "phases.tasks", 0, "total task count exceeds size limit")
		}
		taskIDs := make(map[string]struct{}, len(phase.Tasks))
		incompleteTask := false
		for taskIndex, task := range phase.Tasks {
			taskField := fmt.Sprintf("%s.tasks[%d]", field, taskIndex)
			prefix := phase.ID + "."
			if len(task.ID) > MaxTreeTaskIDLength || !strings.HasPrefix(task.ID, prefix) ||
				!treeTaskSuffixPattern.MatchString(strings.TrimPrefix(task.ID, prefix)) {
				return validationError(ErrorInvalidChecklist, taskField+".id", 0, "task identifier must belong to its phase and have a positive numeric suffix")
			}
			if _, exists := taskIDs[task.ID]; exists {
				return validationError(ErrorInvalidChecklist, taskField+".id", 0, "duplicate task identity")
			}
			taskIDs[task.ID] = struct{}{}
			if err := validateTreeText(task.Title, MaxPhaseTitleRunes, taskField+".title"); err != nil {
				return err
			}
			if err := validateTreeContentRef(task.ContentRef, taskField+".content_ref"); err != nil {
				return err
			}
			if err := validateTaskState(task.Status, task.BlockedReason, taskField); err != nil {
				return err
			}
			if task.Evidence != "" {
				if err := validateTreeText(task.Evidence, 2048, taskField+".evidence"); err != nil {
					return err
				}
			}
			if task.DetailsRef != "" && (len(task.DetailsRef) > MaxTreeDetailsRef || !treeDetailsRefPattern.MatchString(task.DetailsRef)) {
				return validationError(ErrorInvalidFormat, taskField+".details_ref", 0, "details reference must be a semantic lowercase heading identifier")
			}
			if task.Status == TaskCompleted && incompleteTask {
				return validationError(ErrorStateRegression, taskField+".status", 0, "completed tasks must form an ordered prefix")
			}
			if task.Status != TaskCompleted {
				incompleteTask = true
			}
		}
		if len(phase.Acceptance) > MaxTreeAcceptance {
			return validationError(ErrorInvalidChecklist, field+".acceptance", 0, "too many phase acceptance gates")
		}
		if err := validateTreeAcceptance(phase.Acceptance, !incompleteTask, field+".acceptance"); err != nil {
			return err
		}
		if !incompleteTask && !hasIncompleteAcceptance(phase.Acceptance) {
			if incompletePhase {
				return validationError(ErrorStateRegression, field, 0, "completed phases must form an ordered prefix")
			}
		} else {
			incompletePhase = true
		}
	}
	return validateTreeAcceptance(tree.Acceptance, !incompletePhase, "acceptance")
}

func hasIncompleteAcceptance(gates []TreeAcceptance) bool {
	for _, gate := range gates {
		if gate.Status != TaskCompleted {
			return true
		}
	}
	return false
}

func validateTreeAcceptance(gates []TreeAcceptance, prerequisitesCompleted bool, fieldPrefix string) error {
	acceptanceIDs := make(map[string]struct{}, len(gates))
	seenIncompleteAcceptance := false
	for index, gate := range gates {
		field := fmt.Sprintf("%s[%d]", fieldPrefix, index)
		if !treeAcceptancePattern.MatchString(gate.ID) || len(gate.ID) > MaxTreeTaskIDLength {
			return validationError(ErrorInvalidChecklist, field+".id", 0, "acceptance identifier must be a positive A-number")
		}
		if _, exists := acceptanceIDs[gate.ID]; exists {
			return validationError(ErrorInvalidChecklist, field+".id", 0, "duplicate acceptance identity")
		}
		acceptanceIDs[gate.ID] = struct{}{}
		if err := validateTreeText(gate.Title, MaxPhaseTitleRunes, field+".title"); err != nil {
			return err
		}
		if err := validateTreeContentRef(gate.ContentRef, field+".content_ref"); err != nil {
			return err
		}
		if err := validateTaskState(gate.Status, gate.BlockedReason, field); err != nil {
			return err
		}
		if gate.Status == TaskCompleted && !prerequisitesCompleted {
			return validationError(ErrorStateRegression, field+".status", 0, "acceptance cannot complete before required work")
		}
		if gate.Status == TaskCompleted && seenIncompleteAcceptance {
			return validationError(ErrorStateRegression, field+".status", 0, "completed acceptance gates must form an ordered prefix")
		}
		if gate.Status != TaskCompleted {
			seenIncompleteAcceptance = true
		}
	}
	return nil
}

type V2NextAction struct {
	Kind         string `json:"kind"`
	PhaseID      string `json:"phase_id,omitempty"`
	TaskID       string `json:"task_id,omitempty"`
	AcceptanceID string `json:"acceptance_id,omitempty"`
}

const (
	V2ActionTask               = "task"
	V2ActionPhaseAcceptance    = "phase_acceptance"
	V2ActionTerminalAcceptance = "terminal_acceptance"
)

func (tree PlanTree) NextAction() (V2NextAction, bool) {
	for _, phase := range tree.Phases {
		for _, task := range phase.Tasks {
			if task.Status != TaskCompleted {
				return V2NextAction{Kind: V2ActionTask, PhaseID: phase.ID, TaskID: task.ID}, true
			}
		}
		for _, gate := range phase.Acceptance {
			if gate.Status != TaskCompleted {
				return V2NextAction{Kind: V2ActionPhaseAcceptance, PhaseID: phase.ID, AcceptanceID: gate.ID}, true
			}
		}
	}
	for _, gate := range tree.Acceptance {
		if gate.Status != TaskCompleted {
			return V2NextAction{Kind: V2ActionTerminalAcceptance, AcceptanceID: gate.ID}, true
		}
	}
	return V2NextAction{}, false
}

func (tree PlanTree) NextIncompleteTask() (string, string, bool) {
	action, found := tree.NextAction()
	if !found || action.Kind == V2ActionTerminalAcceptance {
		return "", "", false
	}
	return action.PhaseID, action.TaskID, true
}

func ValidatePlanTreeUpdate(previous, next PlanTree) error {
	if previous.ContentRef == "" && next.ContentRef != "" {
		previous.Phases = append([]TreePhase(nil), previous.Phases...)
		for index := range next.Phases {
			if index < len(previous.Phases) && previous.Phases[index].ID == next.Phases[index].ID {
				previous.Phases[index].Tasks = append([]TreeTask(nil), previous.Phases[index].Tasks...)
				previous.Phases[index].Acceptance = append([]TreeAcceptance(nil), previous.Phases[index].Acceptance...)
				previous.Phases[index].ContentRef = next.Phases[index].ContentRef
				for taskIndex := range previous.Phases[index].Tasks {
					if taskIndex < len(next.Phases[index].Tasks) && previous.Phases[index].Tasks[taskIndex].ID == next.Phases[index].Tasks[taskIndex].ID {
						previous.Phases[index].Tasks[taskIndex].ContentRef = next.Phases[index].Tasks[taskIndex].ContentRef
						previous.Phases[index].Tasks[taskIndex].DetailsRef = next.Phases[index].Tasks[taskIndex].DetailsRef
					}
				}
				for gateIndex := range previous.Phases[index].Acceptance {
					if gateIndex < len(next.Phases[index].Acceptance) && previous.Phases[index].Acceptance[gateIndex].ID == next.Phases[index].Acceptance[gateIndex].ID {
						previous.Phases[index].Acceptance[gateIndex].ContentRef = next.Phases[index].Acceptance[gateIndex].ContentRef
					}
				}
			}
		}
		previous.Acceptance = append([]TreeAcceptance(nil), previous.Acceptance...)
		for index := range previous.Acceptance {
			if index < len(next.Acceptance) && previous.Acceptance[index].ID == next.Acceptance[index].ID {
				previous.Acceptance[index].ContentRef = next.Acceptance[index].ContentRef
			}
		}
		previous.ContentRef = next.ContentRef
	}
	if err := previous.Validate(); err != nil {
		return err
	}
	if err := next.Validate(); err != nil {
		return err
	}
	if previous.Name != next.Name || previous.Worktree != next.Worktree {
		return validationError(ErrorStateRegression, "name", 0, "plan or worktree identity cannot change")
	}
	if err := ValidateSchedulingUpdate(previous, next); err != nil {
		return err
	}
	if previous.DerivedV2Status() == StatusCompleted && !reflect.DeepEqual(previous, next) {
		return validationError(ErrorStateRegression, "plan", 0, "completed plans cannot be modified")
	}
	nextPhases := make(map[string]int, len(next.Phases))
	for index, phase := range next.Phases {
		nextPhases[phase.ID] = index
	}
	for index, priorPhase := range previous.Phases {
		nextIndex, exists := nextPhases[priorPhase.ID]
		completedPhase := priorPhase.DerivedV2Status() == V2PhaseCompleted
		hasCompletedTasks := false
		for _, task := range priorPhase.Tasks {
			if task.Status == TaskCompleted {
				hasCompletedTasks = true
			}
		}
		if !exists {
			if hasCompletedTasks {
				return validationError(ErrorStateRegression, "phases", 0, "phase with completed tasks cannot be removed")
			}
			continue
		}
		updated := next.Phases[nextIndex]
		if hasCompletedTasks && len(updated.Acceptance) < len(priorPhase.Acceptance) {
			return validationError(ErrorStateRegression, "phases.acceptance", 0, "started phase cannot remove existing acceptance requirements")
		}
		if hasCompletedTasks {
			for gateIndex, gate := range priorPhase.Acceptance {
				updatedGate := updated.Acceptance[gateIndex]
				if updatedGate.ID != gate.ID || updatedGate.Title != gate.Title {
					return validationError(ErrorStateRegression, "phases.acceptance", 0, "started phase cannot replace or reorder acceptance requirements")
				}
			}
		}
		if hasCompletedTasks && (nextIndex != index || updated.Title != priorPhase.Title) {
			return validationError(ErrorStateRegression, "phases", 0, "phase with completed work cannot change identity or position")
		}
		if completedPhase && !reflect.DeepEqual(priorPhase, updated) {
			return validationError(ErrorStateRegression, "phases", 0, "completed phase cannot change its contents")
		}
		currentTasks := make(map[string]int, len(updated.Tasks))
		for taskIndex, task := range updated.Tasks {
			currentTasks[task.ID] = taskIndex
		}
		for taskIndex, task := range priorPhase.Tasks {
			if task.Status != TaskCompleted {
				continue
			}
			currentIndex, ok := currentTasks[task.ID]
			if !ok || currentIndex != taskIndex || !reflect.DeepEqual(updated.Tasks[currentIndex], task) {
				return validationError(ErrorStateRegression, "phases.tasks", 0, "completed task identity, position or state cannot change")
			}
		}
		for gateIndex, gate := range priorPhase.Acceptance {
			if gate.Status != TaskCompleted {
				continue
			}
			if gateIndex >= len(updated.Acceptance) || !reflect.DeepEqual(updated.Acceptance[gateIndex], gate) {
				return validationError(ErrorStateRegression, "phases.acceptance", 0, "completed phase acceptance cannot change identity, position or state")
			}
		}
	}
	if previous.DerivedV2Progress().CompletedPhases == len(previous.Phases) {
		if len(next.Acceptance) < len(previous.Acceptance) {
			return validationError(ErrorStateRegression, "acceptance", 0, "terminal acceptance cannot be removed after phase completion")
		}
		for index, gate := range previous.Acceptance {
			if next.Acceptance[index].ID != gate.ID || next.Acceptance[index].Title != gate.Title {
				return validationError(ErrorStateRegression, "acceptance", 0, "terminal acceptance identity cannot change after phase completion")
			}
		}
	}
	currentAcceptance := make(map[string]int, len(next.Acceptance))
	for index, gate := range next.Acceptance {
		currentAcceptance[gate.ID] = index
	}
	for index, gate := range previous.Acceptance {
		if gate.Status != TaskCompleted {
			continue
		}
		currentIndex, ok := currentAcceptance[gate.ID]
		if !ok || currentIndex != index || !reflect.DeepEqual(next.Acceptance[currentIndex], gate) {
			return validationError(ErrorStateRegression, "acceptance", 0, "completed acceptance identity, position or state cannot change")
		}
	}
	return nil
}
func validateTaskState(status TaskState, reason, field string) error {
	switch status {
	case TaskPending, TaskInProgress, TaskBlocked, TaskCompleted:
	default:
		return validationError(ErrorInvalidChecklist, field+".status", 0, "invalid task status")
	}
	if status == TaskBlocked && strings.TrimSpace(reason) == "" {
		return validationError(ErrorInvalidChecklist, field+".blocked_reason", 0, "blocked tasks require a reason")
	}
	if status != TaskBlocked && reason != "" {
		return validationError(ErrorInvalidChecklist, field+".blocked_reason", 0, "blocked reason requires blocked status")
	}
	if len(reason) > MaxPlanContentBytes {
		return validationError(ErrorTooLarge, field+".blocked_reason", 0, "blocked reason exceeds size limit")
	}
	return nil
}

func validateTreeText(value string, limit int, field string) error {
	if value == "" || strings.TrimSpace(value) != value || utf8.RuneCountInString(value) > limit {
		return validationError(ErrorInvalidFormat, field, 0, "text must be nonempty, trimmed and within size limit")
	}
	return nil
}

func validateTreeContentRef(ref, field string) error {
	if ref != "" && (len(ref) > MaxTreeDetailsRef || !treeDetailsRefPattern.MatchString(ref)) {
		return validationError(ErrorInvalidFormat, field, 0, "content reference must be a semantic lowercase heading identifier")
	}
	return nil
}
