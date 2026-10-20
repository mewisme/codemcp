package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const (
	CreatePlanToolName = "create_plan"

	maxPlanAuthoringErrorRunes = 1024
)

type PlanAuthoringProvider interface {
	AuthorPlan(context.Context, map[string]any) (any, error)
}

type planAuthoringSlot struct {
	mu       sync.RWMutex
	provider PlanAuthoringProvider
}

func (r *Runtime) SetPlanAuthoringProvider(provider PlanAuthoringProvider) {
	if r == nil {
		return
	}
	r.planAuthoring.mu.Lock()
	r.planAuthoring.provider = provider
	r.planAuthoring.mu.Unlock()
	if guardable, ok := provider.(interface {
		SetSchedulingLeaseGuard(func(string, string, string) bool)
	}); ok {
		guardable.SetSchedulingLeaseGuard(func(workspaceID, worktreeID, name string) bool {
			if name == "" {
				return r.PlanExecutions != nil && len(r.PlanExecutions.WorktreeBindings(workspaceID, worktreeID)) > 0
			}
			return r.PlanExecutions != nil && r.PlanExecutions.HasActivePlanBinding(workspaceID, worktreeID, name)
		})
	}
}

func (r *Runtime) planAuthoringProvider() PlanAuthoringProvider {
	if r == nil {
		return nil
	}
	r.planAuthoring.mu.RLock()
	defer r.planAuthoring.mu.RUnlock()
	return r.planAuthoring.provider
}

func RegisterPlanAuthoringTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(CreatePlanToolName, Schema{
		Name:         CreatePlanToolName,
		Title:        "Create Plan",
		Description:  "Create or update one canonical implementation plan for the current Git worktree of an authorized workspace. Worktree scope follows the trusted project context or persisted shell cwd; plans and progress in other worktrees are isolated. Updates require the current content identity so stale sessions cannot overwrite newer progress. New plans should explicitly select schema_version=2: typed plan_tree is the only order/progress authority, with substantive details Markdown and optional scheduling. Missing schema_version remains V1 for existing clients; V1 authoring retains canonical implementation-order checklists. V2 supports typed scheduling (priority, availability, hold reason, depends_on and preemption) and never infers metadata from Markdown. Scheduling changes are forbidden while an execution binding is active. During an active plan implementation binding, progress updates may complete only the bound next phase, and only a successful non-dry-run canonical write closes that phase for agent completion.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string"},"mode":{"type":"string","enum":["create","update"]},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"schema_version":{"type":"integer","enum":[1,2],"default":1},"plan_content":{"type":"string","minLength":1,"maxLength":524288},"implementation_order":{"type":"string","minLength":1,"maxLength":262144},"details":{"type":"string","minLength":1,"maxLength":524288},"plan_tree":{"type":"object","additionalProperties":false,"properties":{"name":{"type":"string"},"worktree":{"type":"string"},"execution":{"type":"object","additionalProperties":false,"properties":{"mode":{"type":"string","enum":["phase_by_phase","until_timeout"]}}},"phases":{"type":"array","minItems":1,"maxItems":128,"items":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","minLength":1,"maxLength":16},"tasks":{"type":"array","minItems":1,"maxItems":512,"items":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},"blocked_reason":{"type":"string"},"evidence":{"type":"string","maxLength":2048},"content_ref":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}},"required":["id","content_ref","status"]}},"acceptance":{"type":"array","maxItems":256,"items":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},"blocked_reason":{"type":"string"},"content_ref":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}},"required":["id","content_ref","status"]}},"content_ref":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}},"required":["id","content_ref","tasks"]}},"acceptance":{"type":"array","minItems":1,"maxItems":256,"items":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},"blocked_reason":{"type":"string"},"content_ref":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}},"required":["id","content_ref","status"]}},"scheduling":{"type":"object","additionalProperties":false,"properties":{"priority":{"type":"string","enum":["p0","p1","p2","p3"]},"priority_reason":{"type":"string","maxLength":240},"availability":{"type":"string","enum":["enabled","on_hold"]},"hold_reason":{"type":"string","maxLength":240},"depends_on":{"type":"array","maxItems":32,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"}},"preemption":{"type":"string","enum":["after_phase","manual_only"]}}},"content_ref":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}},"required":["content_ref","phases","acceptance"]},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"dry_run":{"type":"boolean","default":false}},"required":["workspace_id","mode","name"],"oneOf":[{"allOf":[{"properties":{"schema_version":{"enum":[1]}}},{"required":["plan_content","implementation_order"]},{"not":{"anyOf":[{"required":["plan_tree"]},{"required":["details"]}]}}]},{"allOf":[{"properties":{"schema_version":{"const":2}},"required":["schema_version","plan_tree","details"]},{"not":{"anyOf":[{"required":["plan_content"]},{"required":["implementation_order"]}]}}]}]}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"worktree_id":{"type":"string"},"archived":{"type":"boolean"},"name":{"type":"string"},"content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"status":{"type":"string","enum":["pending","in_progress","completed"]},"phase_count":{"type":"integer","minimum":1,"maximum":128},"completed_phase_count":{"type":"integer","minimum":0,"maximum":128},"next_phase":{"type":"object","properties":{"id":{"type":"string"},"title":{"type":"string"}},"required":["id","title"],"additionalProperties":false},"dry_run":{"type":"boolean"},"next_action":{"type":"object","additionalProperties":false,"properties":{"kind":{"type":"string","enum":["task","phase_acceptance","terminal_acceptance"]},"phase_id":{"type":"string"},"task_id":{"type":"string"},"acceptance_id":{"type":"string"}},"required":["kind"]},"scheduling":{"type":"object","additionalProperties":false,"properties":{"priority":{"type":"string","enum":["p0","p1","p2","p3"]},"priority_reason":{"type":"string","maxLength":240},"availability":{"type":"string","enum":["enabled","on_hold"]},"hold_reason":{"type":"string","maxLength":240},"depends_on":{"type":"array","maxItems":32,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"}},"preemption":{"type":"string","enum":["after_phase","manual_only"]}}}},"required":["path","worktree_id","archived","name","content_id","status","phase_count","completed_phase_count","dry_run"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit),
		Capability:   toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if isV2PlanAuthoringCall(args) {
			if err := rejectV2InlineDescriptions(args["plan_tree"]); err != nil {
				return boundedPlanAuthoringError(err), nil
			}
		}
		var transition plandoc.ExecutionTransition
		transitionPrepared := false
		var boundV2Tree plandoc.PlanTree
		sessionKey := planExecutionSessionKey(ctx)
		workspaceID := stringArgument(args, "workspace_id")
		worktreeID, err := planWorktreeIDForCall(ctx, runtime, sessionKey, workspaceID)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		ctx = plandoc.WithWorktreeID(ctx, worktreeID)
		dryRun, _ := args["dry_run"].(bool)
		if runtime != nil && runtime.PlanExecutions != nil && stringArgument(args, "mode") == "update" {
			if binding, ok := runtime.PlanExecutions.LookupWorktree(sessionKey, workspaceID, worktreeID); ok {
				if binding.WorktreeID != "" && binding.WorktreeID != worktreeID {
					return boundedPlanAuthoringError(errors.New("plan execution binding belongs to a different worktree")), nil
				}
				if isV2PlanAuthoringCall(args) {
					tree, contentID, err := parseV2PlanAuthoringTree(args, worktreeID)
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					baseline, err := readBoundV2Plan(runtime, workspaceID, worktreeID, stringArgument(args, "name"), false)
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					if baseline.ContentID() != binding.BaselineContentID || baseline.ContentID() != stringArgument(args, "expected_content_id") {
						return boundedPlanAuthoringError(errors.New("bound V2 plan baseline revision is stale")), nil
					}
					baselineTree, _ := baseline.V2Tree()
					if err := validateBoundV2AuthoringScope(baselineTree, tree, binding); err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					transition, err = runtime.PlanExecutions.PrepareUpdateV2Worktree(sessionKey, workspaceID, worktreeID, stringArgument(args, "name"), stringArgument(args, "expected_content_id"), tree, contentID)
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					boundV2Tree = tree
				} else {
					next, err := plandoc.ParseParts(stringArgument(args, "plan_content"), stringArgument(args, "implementation_order"))
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					next, err = next.WithArtifactMetadata(stringArgument(args, "name"), worktreeID)
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
					transition, err = runtime.PlanExecutions.PrepareUpdateWorktree(sessionKey, workspaceID, worktreeID, stringArgument(args, "name"), stringArgument(args, "expected_content_id"), next)
					if err != nil {
						return boundedPlanAuthoringError(err), nil
					}
				}
				transitionPrepared = true
			}
		}
		if runtime == nil {
			return boundedPlanAuthoringError(errors.New("plan authoring is unavailable")), nil
		}
		if runtime.PlanExecutions != nil && stringArgument(args, "mode") == "update" {
			item, itemErr := runtime.Workspaces.Get(workspaceID)
			if itemErr != nil {
				return boundedPlanAuthoringError(itemErr), nil
			}
			finish, mutationErr := runtime.PlanExecutions.BeginScopedMutation(sessionKey, workspaceID, worktreeID, workspacestate.New(item.Path).Root())
			if mutationErr != nil {
				return boundedPlanAuthoringError(mutationErr), nil
			}
			defer finish()
		}
		provider := runtime.planAuthoringProvider()
		if provider == nil {
			return boundedPlanAuthoringError(errors.New("plan authoring is unavailable")), nil
		}
		value, err := provider.AuthorPlan(ctx, cloneMap(args))
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if transitionPrepared && !dryRun {
			if isV2PlanAuthoringCall(args) {
				result, err := parseBoundV2AuthoringResult(value)
				if err != nil {
					return boundedPlanAuthoringError(err), nil
				}
				if result.Name != stringArgument(args, "name") || result.WorktreeID != worktreeID || result.DryRun {
					return boundedPlanAuthoringError(errors.New("V2 authoring result scope mismatch")), nil
				}
				persisted, err := readBoundV2Plan(runtime, workspaceID, worktreeID, result.Name, result.Archived)
				if err != nil {
					return boundedPlanAuthoringError(err), nil
				}
				if persisted.ContentID() != result.ContentID {
					return boundedPlanAuthoringError(errors.New("persisted V2 revision differs from authoring result")), nil
				}
				actualTree, _ := persisted.V2Tree()
				if !reflect.DeepEqual(actualTree, boundV2Tree) {
					return boundedPlanAuthoringError(errors.New("persisted V2 progress differs from validated authoring request")), nil
				}
				transition, err = runtime.PlanExecutions.PrepareUpdateV2Worktree(sessionKey, workspaceID, worktreeID, result.Name, stringArgument(args, "expected_content_id"), actualTree, result.ContentID)
				if err != nil {
					return boundedPlanAuthoringError(err), nil
				}
			}
			if err := runtime.PlanExecutions.CommitUpdate(sessionKey, transition); err != nil {
				return boundedPlanAuthoringError(err), nil
			}
		}
		if !dryRun {
			runtime.observePreemptionRefresh(workspaceID, worktreeID)
		}
		return JSONResult(value), nil
	})
}

type boundV2AuthoringResult struct {
	Name       string `json:"name"`
	WorktreeID string `json:"worktree_id"`
	ContentID  string `json:"content_id"`
	Archived   bool   `json:"archived"`
	DryRun     bool   `json:"dry_run"`
}

func parseBoundV2AuthoringResult(value any) (boundV2AuthoringResult, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return boundV2AuthoringResult{}, errors.New("V2 authoring result cannot be validated")
	}
	var result boundV2AuthoringResult
	if err := json.Unmarshal(encoded, &result); err != nil || !strings.HasPrefix(result.ContentID, "sha256:") || len(result.ContentID) != 71 {
		return boundV2AuthoringResult{}, errors.New("V2 authoring result lacks canonical revision")
	}
	return result, nil
}

func readBoundV2Plan(runtime *Runtime, workspaceID, worktreeID, name string, archived bool) (plandoc.VersionedDocument, error) {
	if runtime == nil || runtime.Workspaces == nil {
		return plandoc.VersionedDocument{}, errors.New("workspace plan state is unavailable")
	}
	if err := plandoc.ValidateName(name); err != nil {
		return plandoc.VersionedDocument{}, err
	}
	item, err := runtime.Workspaces.Get(workspaceID)
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	scope, err := plandoc.ScopeDirectory(worktreeID)
	if archived {
		scope, err = plandoc.DoneDirectory(worktreeID)
	}
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	root, err := os.OpenRoot(workspacestate.New(item.Path).Root())
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	defer root.Close()
	path := filepath.Join(scope, name+".md")
	entry, err := root.Lstat(path)
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	if !entry.Mode().IsRegular() || entry.Size() > int64(plandoc.MaxDocumentBytes) {
		return plandoc.VersionedDocument{}, errors.New("bound V2 plan is not a regular bounded file")
	}
	file, err := root.Open(path)
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(entry, opened) {
		return plandoc.VersionedDocument{}, errors.New("bound V2 plan changed while opening")
	}
	content, err := io.ReadAll(io.LimitReader(file, int64(plandoc.MaxDocumentBytes)+1))
	if err != nil || len(content) > plandoc.MaxDocumentBytes {
		return plandoc.VersionedDocument{}, errors.New("bound V2 plan could not be read within size limit")
	}
	document, err := plandoc.ParseVersioned(content)
	if err != nil {
		return plandoc.VersionedDocument{}, err
	}
	if document.SchemaVersion() != plandoc.V2SchemaVersion {
		return plandoc.VersionedDocument{}, errors.New("bound plan must remain V2")
	}
	return document.WithArtifactMetadata(name, worktreeID)
}

func validateBoundV2AuthoringScope(previous, next plandoc.PlanTree, binding plandoc.ExecutionBinding) error {
	if previous.Name != next.Name || previous.Worktree != next.Worktree || previous.Title != next.Title || previous.Overview != next.Overview ||
		(previous.ContentRef != "" && previous.ContentRef != next.ContentRef) || len(previous.Phases) != len(next.Phases) {
		return errors.New("bound V2 update cannot change plan identity")
	}
	if previous.Execution.EffectiveMode() != next.Execution.EffectiveMode() || previous.Scheduling.Fingerprint() != next.Scheduling.Fingerprint() {
		return errors.New("bound V2 update cannot change scheduling policy or execution mode")
	}
	if !sameBoundV2Acceptance(previous.Acceptance, next.Acceptance) {
		terminalPhase := len(previous.Phases) > 0 && binding.CompletedPhases == len(previous.Phases)-1
		if !terminalPhase || next.DerivedV2Progress().CompletedPhases != len(next.Phases) || !sameBoundV2AcceptanceIdentity(previous.Acceptance, next.Acceptance) {
			return errors.New("bound V2 update may change terminal acceptance only after final phase completion")
		}
	}
	for index, phase := range previous.Phases {
		updated := next.Phases[index]
		if phase.ID != updated.ID || phase.Title != updated.Title || (phase.ContentRef != "" && phase.ContentRef != updated.ContentRef) {
			return fmt.Errorf("bound V2 update cannot change phase %s identity or order", phase.ID)
		}
		if index != binding.CompletedPhases {
			if !sameBoundV2Phase(phase, updated) {
				return fmt.Errorf("bound V2 update may change only bound phase %s", binding.Phase.ID)
			}
			continue
		}
	}
	return nil
}

func sameBoundV2Phase(before, after plandoc.TreePhase) bool {
	if len(before.Tasks) != len(after.Tasks) || len(before.Acceptance) != len(after.Acceptance) {
		return false
	}
	for i, task := range before.Tasks {
		updated := after.Tasks[i]
		if task.ID != updated.ID || task.Title != updated.Title || task.Status != updated.Status ||
			task.BlockedReason != updated.BlockedReason || task.Evidence != updated.Evidence ||
			(task.ContentRef != "" && task.ContentRef != updated.ContentRef) ||
			(task.DetailsRef != "" && task.DetailsRef != updated.DetailsRef) {
			return false
		}
	}
	return sameBoundV2Acceptance(before.Acceptance, after.Acceptance)
}

func sameBoundV2AcceptanceIdentity(before, after []plandoc.TreeAcceptance) bool {
	if len(before) != len(after) {
		return false
	}
	for i, gate := range before {
		updated := after[i]
		if gate.ID != updated.ID || gate.Title != updated.Title ||
			(gate.ContentRef != "" && gate.ContentRef != updated.ContentRef) {
			return false
		}
	}
	return true
}

func sameBoundV2Acceptance(before, after []plandoc.TreeAcceptance) bool {
	if len(before) != len(after) {
		return false
	}
	for i, gate := range before {
		updated := after[i]
		if gate.ID != updated.ID || gate.Title != updated.Title || gate.Status != updated.Status ||
			gate.BlockedReason != updated.BlockedReason || (gate.ContentRef != "" && gate.ContentRef != updated.ContentRef) {
			return false
		}
	}
	return true
}

func rejectV2InlineDescriptions(value any) error {
	root, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	for _, field := range []string{"title", "overview"} {
		if _, found := root[field]; found {
			return fmt.Errorf("V2 plan %s belongs only in referenced Markdown content", field)
		}
	}
	checkGates := func(value any) error {
		gates, _ := value.([]any)
		for _, raw := range gates {
			gate, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			if _, found := gate["title"]; found {
				return errors.New("V2 acceptance title belongs in referenced Markdown content")
			}
		}
		return nil
	}
	if err := checkGates(root["acceptance"]); err != nil {
		return err
	}
	phases, _ := root["phases"].([]any)
	for _, raw := range phases {
		phase, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		for _, field := range []string{"title", "overview"} {
			if _, found := phase[field]; found {
				return fmt.Errorf("V2 phase %s belongs in referenced Markdown content", field)
			}
		}
		if err := checkGates(phase["acceptance"]); err != nil {
			return err
		}
		tasks, _ := phase["tasks"].([]any)
		for _, rawTask := range tasks {
			task, ok := rawTask.(map[string]any)
			if !ok {
				continue
			}
			for _, field := range []string{"title", "details_ref"} {
				if _, found := task[field]; found {
					return fmt.Errorf("V2 task %s belongs in referenced Markdown content", field)
				}
			}
		}
	}
	return nil
}

func isV2PlanAuthoringCall(args map[string]any) bool {
	switch value := args["schema_version"].(type) {
	case int:
		return value == plandoc.V2SchemaVersion
	case float64:
		return value == float64(plandoc.V2SchemaVersion)
	case json.Number:
		return value.String() == "2"
	}
	return false
}

func parseV2PlanAuthoringTree(args map[string]any, worktreeID string) (plandoc.PlanTree, string, error) {
	raw, exists := args["plan_tree"]
	if !exists {
		return plandoc.PlanTree{}, "", errors.New("V2 plan_tree is required")
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return plandoc.PlanTree{}, "", errors.New("invalid V2 tree")
	}
	var tree plandoc.PlanTree
	decoder := json.NewDecoder(strings.NewReader(string(encoded)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&tree); err != nil {
		return plandoc.PlanTree{}, "", errors.New("invalid V2 tree structure")
	}
	if tree.Name != "" && tree.Name != stringArgument(args, "name") {
		return plandoc.PlanTree{}, "", errors.New("V2 plan identity mismatch")
	}
	if tree.Worktree != "" && tree.Worktree != worktreeID {
		return plandoc.PlanTree{}, "", errors.New("V2 worktree scope mismatch")
	}
	tree.Name = stringArgument(args, "name")
	tree.Worktree = worktreeID
	details, ok := args["details"].(string)
	if !ok {
		return plandoc.PlanTree{}, "", errors.New("V2 Markdown details are required")
	}
	document, err := plandoc.NewVersionedV2(tree, details)
	if err != nil {
		return plandoc.PlanTree{}, "", err
	}
	resolved, ok := document.V2Tree()
	if !ok {
		return plandoc.PlanTree{}, "", errors.New("V2 content reference projection unavailable")
	}
	return resolved, document.ContentID(), nil
}

func planWorktreeIDForCall(ctx context.Context, runtime *Runtime, sessionKey, workspaceID string) (string, error) {
	if runtime == nil || runtime.Workspaces == nil {
		return "", errors.New("plan authoring is unavailable")
	}
	if runtime.PlanWorktrees != nil && strings.TrimSpace(sessionKey) != "" {
		if binding, ok := runtime.PlanWorktrees.Lookup(sessionKey, workspaceID); ok {
			return binding.WorktreeID, nil
		}
	}
	item, err := runtime.Workspaces.Get(workspaceID)
	if err != nil {
		return "", err
	}
	path := item.Path
	if runtime.Shell != nil {
		if status, statusErr := runtime.Shell.Status(workspaceID); statusErr == nil && strings.TrimSpace(status.CWD) != "" {
			path = status.CWD
		}
	}
	worktree, err := plandoc.ResolveWorktree(ctx, item.Path, path)
	if err != nil {
		return "", err
	}
	return worktree.ID, nil
}

func boundedPlanAuthoringError(err error) Result {
	if err == nil {
		err = errors.New("plan authoring failed")
	}
	message := strings.TrimSpace(err.Error())
	runes := []rune(message)
	if len(runes) > maxPlanAuthoringErrorRunes {
		message = string(runes[:maxPlanAuthoringErrorRunes]) + "…"
	}
	return ErrorResult(errors.New(message))
}
