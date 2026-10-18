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
	Title         string    `json:"title" yaml:"title"`
	Status        TaskState `json:"status" yaml:"status"`
	BlockedReason string    `json:"blocked_reason,omitempty" yaml:"blocked_reason,omitempty"`
	DetailsRef    string    `json:"details_ref,omitempty" yaml:"details_ref,omitempty"`
	Evidence      string    `json:"evidence,omitempty" yaml:"evidence,omitempty"`
}

type TreePhase struct {
	ID       string     `json:"id" yaml:"id"`
	Title    string     `json:"title" yaml:"title"`
	Overview string     `json:"overview,omitempty" yaml:"overview,omitempty"`
	Tasks    []TreeTask `json:"tasks" yaml:"tasks"`
}

type TreeAcceptance struct {
	ID            string    `json:"id" yaml:"id"`
	Title         string    `json:"title" yaml:"title"`
	Status        TaskState `json:"status" yaml:"status"`
	BlockedReason string    `json:"blocked_reason,omitempty" yaml:"blocked_reason,omitempty"`
}

type PlanTree struct {
	Name       string           `json:"name" yaml:"name"`
	Title      string           `json:"title" yaml:"title"`
	Overview   string           `json:"overview" yaml:"overview"`
	Worktree   string           `json:"worktree" yaml:"worktree"`
	Execution  ExecutionPolicy  `json:"execution,omitempty" yaml:"execution,omitempty"`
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
	if err := tree.Execution.Validate(); err != nil {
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
		if _, exists := phaseIDs[phase.ID]; exists {
			return validationError(ErrorInvalidPhase, field+".id", 0, "duplicate phase identity")
		}
		phaseIDs[phase.ID] = struct{}{}
		if len(phase.Overview) > MaxPlanContentBytes {
			return validationError(ErrorTooLarge, field+".overview", 0, "phase overview exceeds size limit")
		}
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
		if !incompleteTask && incompletePhase {
			return validationError(ErrorStateRegression, field, 0, "completed phases must form an ordered prefix")
		}
		if incompleteTask {
			incompletePhase = true
		}
	}
	acceptanceIDs := make(map[string]struct{}, len(tree.Acceptance))
	seenIncompleteAcceptance := false
	for index, gate := range tree.Acceptance {
		field := fmt.Sprintf("acceptance[%d]", index)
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
		if err := validateTaskState(gate.Status, gate.BlockedReason, field); err != nil {
			return err
		}
		if gate.Status == TaskCompleted && incompletePhase {
			return validationError(ErrorStateRegression, field+".status", 0, "acceptance cannot complete before all phases")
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

func (tree PlanTree) NextIncompleteTask() (string, string, bool) {
	for _, phase := range tree.Phases {
		for _, task := range phase.Tasks {
			if task.Status != TaskCompleted {
				return phase.ID, task.ID, true
			}
		}
	}
	return "", "", false
}

func ValidatePlanTreeUpdate(previous, next PlanTree) error {
	if err := previous.Validate(); err != nil {
		return err
	}
	if err := next.Validate(); err != nil {
		return err
	}
	if previous.Name != next.Name || previous.Worktree != next.Worktree {
		return validationError(ErrorStateRegression, "name", 0, "plan or worktree identity cannot change")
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
		completedPhase := true
		hasCompletedTasks := false
		for _, task := range priorPhase.Tasks {
			if task.Status != TaskCompleted {
				completedPhase = false
			} else {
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
