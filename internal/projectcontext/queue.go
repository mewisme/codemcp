package projectcontext

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const MaxPlanQueueScanEntries = MaxPlanScanCount

type PlanQueueLease struct {
	PlanName string `json:"plan_name"`
	PhaseID  string `json:"phase_id,omitempty"`
	Closed   bool   `json:"closed"`
}

type PlanQueueCandidate struct {
	Name              string                   `json:"name"`
	ContentID         string                   `json:"content_id"`
	Priority          plandoc.PlanPriority     `json:"priority"`
	EffectivePriority plandoc.PlanPriority     `json:"effective_priority"`
	PrioritySource    string                   `json:"priority_source"`
	Availability      plandoc.PlanAvailability `json:"availability"`
	Preemption        plandoc.PlanPreemption   `json:"preemption"`
	DependsOn         []string                 `json:"depends_on"`
	Status            plandoc.Status           `json:"status"`
	CompletedPhases   int                      `json:"completed_phases"`
	TotalPhases       int                      `json:"total_phases"`
	Eligible          bool                     `json:"eligible"`
	ActiveBinding     bool                     `json:"active_binding"`
	Blockers          []string                 `json:"blockers"`
	Reason            string                   `json:"reason"`
}

type PlanQueuePreview struct {
	WorktreeID           string               `json:"worktree_id"`
	LeaseState           string               `json:"lease_state"`
	ScanComplete         bool                 `json:"scan_complete"`
	AdmissionAllowed     bool                 `json:"admission_allowed"`
	TotalEntries         int                  `json:"total_entries"`
	ScannedEntries       int                  `json:"scanned_entries"`
	DiagnosticCount      int                  `json:"diagnostic_count"`
	Diagnostics          []PlanDiagnostic     `json:"diagnostics"`
	DiagnosticsTruncated bool                 `json:"diagnostics_truncated"`
	Candidates           []PlanQueueCandidate `json:"candidates"`
	Recommended          string               `json:"recommended,omitempty"`
	RecommendationReason string               `json:"recommendation_reason"`
	ActiveBindings       []PlanQueueLease     `json:"active_bindings"`
	Focus                *PlanSummary         `json:"focus,omitempty"`
	Preemption           *PhasePreemption     `json:"preemption,omitempty"`
}

type queueArtifact struct {
	summary  PlanSummary
	view     PlanView
	filename string
}

func PreviewPlanQueue(workspaceRoot, worktreeID, focusName string, leases []PlanQueueLease) (PlanQueuePreview, error) {
	return previewPlanQueueWithScheduling(workspaceRoot, worktreeID, focusName, leases, nil, false)
}

func PreviewPlanQueueWithScheduling(workspaceRoot, worktreeID, name string, policy plandoc.PlanScheduling, leases []PlanQueueLease) (PlanQueuePreview, error) {
	return previewPlanQueueWithScheduling(workspaceRoot, worktreeID, name, leases, &policy, false)
}

func PreviewPlanQueueForBoundSession(workspaceRoot, worktreeID, focusName string, leases []PlanQueueLease) (PlanQueuePreview, error) {
	return previewPlanQueueWithScheduling(workspaceRoot, worktreeID, focusName, leases, nil, true)
}

func previewPlanQueueWithScheduling(workspaceRoot, worktreeID, focusName string, leases []PlanQueueLease, proposed *plandoc.PlanScheduling, verifiedOwner bool) (PlanQueuePreview, error) {
	if worktreeID == "" {
		worktreeID = plandoc.MainWorktreeID
	}
	if err := plandoc.ValidateWorktreeID(worktreeID); err != nil {
		return PlanQueuePreview{}, err
	}
	if focusName != "" {
		if err := plandoc.ValidateName(focusName); err != nil {
			return PlanQueuePreview{}, err
		}
	}
	result := PlanQueuePreview{
		WorktreeID: worktreeID, ScanComplete: true, LeaseState: "available",
		Candidates: []PlanQueueCandidate{}, Diagnostics: []PlanDiagnostic{},
		ActiveBindings:       append([]PlanQueueLease(nil), leases...),
		RecommendationReason: "No eligible plan can be recommended.",
	}
	sort.Slice(result.ActiveBindings, func(i, j int) bool {
		if result.ActiveBindings[i].PlanName == result.ActiveBindings[j].PlanName {
			return result.ActiveBindings[i].PhaseID < result.ActiveBindings[j].PhaseID
		}
		return result.ActiveBindings[i].PlanName < result.ActiveBindings[j].PlanName
	})
	scope, err := plandoc.ScopeDirectory(worktreeID)
	if err != nil {
		return result, err
	}
	scopeRoot := filepath.Join(workspacestate.New(workspaceRoot).Root(), scope)
	info, err := os.Lstat(scopeRoot)
	if errors.Is(err, os.ErrNotExist) {
		if focusName != "" {
			return result, &PlanNotFoundError{Name: focusName}
		}
		result.RecommendationReason = "No canonical plans were found in this worktree."
		result.AdmissionAllowed = false
		return result, nil
	}
	if err != nil {
		return result, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		result.ScanComplete = false
		addQueueDiagnostic(&result, "", scopeRoot, errors.New("plan scope must be a real directory"))
		return result, nil
	}
	root, err := os.OpenRoot(scopeRoot)
	if err != nil {
		return result, err
	}
	defer root.Close()
	verified, err := root.Stat(".")
	if err != nil || !verified.IsDir() || !os.SameFile(info, verified) {
		result.ScanComplete = false
		addQueueDiagnostic(&result, "", scopeRoot, errors.New("plan scope changed while opening"))
		return result, nil
	}

	artifacts := make(map[string]queueArtifact)
	for _, view := range []PlanView{PlanViewActive, PlanViewDone, PlanViewArchive} {
		relative := "."
		if view != PlanViewActive {
			relative = string(view)
		}
		names, total, dirError := queueDirectoryNames(root, relative, view, worktreeID == plandoc.MainWorktreeID)
		if dirError != nil {
			result.ScanComplete = false
			addQueueDiagnostic(&result, "", planRelativePath(scope, relative), dirError)
			continue
		}
		result.TotalEntries += total
		if len(names) > MaxPlanQueueScanEntries-result.ScannedEntries {
			result.ScanComplete = false
			names = names[:max(0, MaxPlanQueueScanEntries-result.ScannedEntries)]
		}
		result.ScannedEntries += len(names)
		for _, filename := range names {
			name := strings.TrimSuffix(filename, ".md")
			viewScope := scope
			if view != PlanViewActive {
				viewScope = filepath.Join(scope, relative)
			}
			dirRoot := root
			var child *os.Root
			if view != PlanViewActive {
				child, err = root.OpenRoot(relative)
				if err != nil {
					result.ScanComplete = false
					addQueueDiagnostic(&result, name, planRelativePath(viewScope, filename), err)
					continue
				}
				dirRoot = child
			}
			summary, readErr := readPlanSummary(dirRoot, viewScope, filename, worktreeID, view != PlanViewActive)
			if child != nil {
				_ = child.Close()
			}
			if readErr != nil {
				result.ScanComplete = false
				addQueueDiagnostic(&result, name, planRelativePath(viewScope, filename), readErr)
				continue
			}
			if (view == PlanViewDone && summary.Status != plandoc.StatusCompleted) ||
				(view == PlanViewActive && summary.Status == plandoc.StatusCompleted) {
				result.ScanComplete = false
				addQueueDiagnostic(&result, name, summary.Path, errors.New("plan status conflicts with its canonical directory"))
				continue
			}
			if previous, duplicate := artifacts[name]; duplicate {
				result.ScanComplete = false
				addQueueDiagnostic(&result, name, summary.Path, fmt.Errorf("plan identity also appears in %s", previous.summary.Path))
				continue
			}
			artifacts[name] = queueArtifact{summary: summary, view: view, filename: filename}
		}
	}
	if result.TotalEntries > MaxPlanQueueScanEntries {
		result.ScanComplete = false
	}
	if focusName != "" {
		focus, ok := artifacts[focusName]
		if ok {
			copy := focus.summary
			result.Focus = &copy
		} else {
			focus, err := queueReadExactFocus(root, scope, worktreeID, focusName)
			if err != nil {
				addQueueDiagnostic(&result, focusName, planRelativePath(scope, focusName+".md"), err)
			} else if focus != nil {
				result.Focus = focus
			}
		}
	}

	if proposed != nil {
		artifact, ok := artifacts[focusName]
		if !ok || artifact.view != PlanViewActive {
			result.ScanComplete = false
			addQueueDiagnostic(&result, focusName, "", errors.New("scheduled target is not an active canonical plan"))
		} else if err := proposed.Validate(focusName); err != nil {
			result.ScanComplete = false
			addQueueDiagnostic(&result, focusName, artifact.summary.Path, err)
		} else {
			artifact.summary.Scheduling = proposed.Effective()
			artifact.summary.PrioritySource = "default"
			if proposed.Priority != "" {
				artifact.summary.PrioritySource = "authored"
			}
			artifacts[focusName] = artifact
		}
	}
	visiting := make(map[string]int, len(artifacts))
	stack := []string{}
	cycles := make(map[string]bool)
	var visit func(string)
	visit = func(name string) {
		if visiting[name] == 2 {
			return
		}
		if visiting[name] == 1 {
			for i := len(stack) - 1; i >= 0; i-- {
				cycles[stack[i]] = true
				if stack[i] == name {
					break
				}
			}
			return
		}
		visiting[name] = 1
		stack = append(stack, name)
		for _, dep := range artifacts[name].summary.Scheduling.DependsOn {
			if _, found := artifacts[dep]; found {
				visit(dep)
			}
		}
		stack = stack[:len(stack)-1]
		visiting[name] = 2
	}
	keys := make([]string, 0, len(artifacts))
	for name := range artifacts {
		keys = append(keys, name)
	}
	sort.Strings(keys)
	for _, name := range keys {
		visit(name)
	}
	if len(cycles) > 0 {
		result.ScanComplete = false
		addQueueDiagnostic(&result, "", "", errors.New("hard-dependency graph contains a cycle"))
	}

	leased := map[string]bool{}
	for _, lease := range leases {
		leased[lease.PlanName] = true
	}
	for _, name := range keys {
		artifact := artifacts[name]
		if artifact.view != PlanViewActive {
			continue
		}
		s := artifact.summary
		candidate := PlanQueueCandidate{
			Name: name, ContentID: s.ContentID, Priority: s.Scheduling.Priority,
			EffectivePriority: s.Scheduling.Priority,
			PrioritySource:    "authored", Availability: s.Scheduling.Availability,
			Preemption: s.Scheduling.Preemption,
			DependsOn:  append([]string{}, s.Scheduling.DependsOn...),
			Status:     s.Status, CompletedPhases: s.CompletedPhaseCount, TotalPhases: s.PhaseCount,
			Blockers: []string{}, ActiveBinding: leased[name],
		}
		candidate.PrioritySource = s.PrioritySource
		if candidate.PrioritySource == "" {
			candidate.PrioritySource = "default"
		}
		if cycles[name] {
			candidate.Blockers = append(candidate.Blockers, "dependency_cycle")
		}
		if s.Scheduling.Availability == plandoc.AvailabilityOnHold {
			candidate.Blockers = append(candidate.Blockers, "on_hold")
		}
		for _, dep := range s.Scheduling.DependsOn {
			prerequisite, found := artifacts[dep]
			switch {
			case !found:
				candidate.Blockers = append(candidate.Blockers, "dependency_missing:"+dep)
				result.ScanComplete = false
				addQueueDiagnostic(&result, name, s.Path, fmt.Errorf("declared dependency %q cannot be resolved in this worktree", dep))
			case prerequisite.view == PlanViewArchive:
				candidate.Blockers = append(candidate.Blockers, "dependency_abandoned:"+dep)
				result.ScanComplete = false
				addQueueDiagnostic(&result, name, s.Path, fmt.Errorf("declared dependency %q is abandoned", dep))
			case prerequisite.view != PlanViewDone || prerequisite.summary.Status != plandoc.StatusCompleted:
				candidate.Blockers = append(candidate.Blockers, "dependency_incomplete:"+dep)
			}
		}
		if leased[name] {
			candidate.Blockers = append(candidate.Blockers, "active_binding")
		}
		candidate.Eligible = len(candidate.Blockers) == 0
		if candidate.Eligible {
			candidate.Reason = "All declared hard dependencies are completed and plan is enabled."
		} else {
			candidate.Reason = "Not eligible: " + strings.Join(candidate.Blockers, ", ") + "."
		}
		result.Candidates = append(result.Candidates, candidate)
	}
	sort.Slice(result.Candidates, func(i, j int) bool {
		left, right := result.Candidates[i], result.Candidates[j]
		if left.Eligible != right.Eligible {
			return left.Eligible
		}
		priority := func(p plandoc.PlanPriority) int {
			switch p {
			case plandoc.PriorityP0:
				return 0
			case plandoc.PriorityP1:
				return 1
			case plandoc.PriorityP2:
				return 2
			default:
				return 3
			}
		}
		if priority(left.EffectivePriority) != priority(right.EffectivePriority) {
			return priority(left.EffectivePriority) < priority(right.EffectivePriority)
		}
		return left.Name < right.Name
	})
	if result.DiagnosticCount > 0 {
		result.ScanComplete = false
	}
	if len(leases) > 0 {
		result.LeaseState = "active"
	} else if !verifiedOwner {
		marker, markerErr := plandoc.ExecutionLeaseMarkerPresent(workspacestate.New(workspaceRoot).Root(), worktreeID)
		if markerErr != nil {
			result.LeaseState = "invalid"
			result.ScanComplete = false
			addQueueDiagnostic(&result, "", "", fmt.Errorf("inspect durable worktree execution lease: %w", markerErr))
		} else if marker {
			result.LeaseState = "recovery_required"
		}
	}
	result.AdmissionAllowed = result.ScanComplete && result.LeaseState == "available"
	switch {
	case !result.ScanComplete:
		result.RecommendationReason = "Incomplete, invalid, ambiguous or cyclic plan discovery prevents queue admission; explicit plan inspection remains read-only."
	case len(leases) > 0:
		result.RecommendationReason = "A trusted execution binding already owns this worktree; no replacement admission is recommended."
	case result.LeaseState == "recovery_required":
		result.RecommendationReason = "A durable execution lease remains without a live in-memory binding; trusted operator recovery is required before admission."
		ownerLock := filepath.Join(workspacestate.New(workspaceRoot).Root(), "plan-execution-leases", worktreeID+".owner.lock")
		if _, err := os.Lstat(ownerLock); errors.Is(err, os.ErrNotExist) {
			result.RecommendationReason = "A durable execution lease has no matching owner-lock metadata; it may be from an older runtime or interrupted acquisition. Operator-approved legacy lease recovery is required before admission."
		}
	case len(result.Candidates) > 0 && result.Candidates[0].Eligible:
		result.Recommended = result.Candidates[0].Name
		result.RecommendationReason = "Highest authored eligible priority; ties are resolved by exact plan name. Dependency blockers never receive a priority override."
	default:
		result.RecommendationReason = "No eligible enabled plan with fully completed hard prerequisites."
	}
	if len(leases) == 1 {
		if decision, assessErr := AssessPhasePreemption(result, leases[0].PlanName, leases[0].Closed); assessErr == nil && decision.RequiredAtBoundary {
			result.Preemption = &decision
		}
	}
	return result, nil
}

func queueDirectoryNames(root *os.Root, relative string, view PlanView, main bool) ([]string, int, error) {
	if relative != "." {
		info, err := root.Lstat(relative)
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, nil
		}
		if err != nil {
			return nil, 0, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, 0, errors.New("plan archive must be a real directory")
		}
	}
	dir, err := root.Open(relative)
	if err != nil {
		return nil, 0, err
	}
	defer dir.Close()
	names := []string{}
	count := 0
	for {
		entries, err := dir.ReadDir(128)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, count, err
		}
		for _, entry := range entries {
			if view == PlanViewActive && entry.IsDir() &&
				(entry.Name() == plandoc.DoneNamespace() || entry.Name() == plandoc.ArchiveNamespace() ||
					(main && entry.Name() == plandoc.WorktreeNamespace())) {
				continue
			}
			count++
			if len(names) < MaxPlanQueueScanEntries+1 {
				names = append(names, entry.Name())
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
	}
	sort.Strings(names)
	return names, count, nil
}

func queueReadExactFocus(root *os.Root, scope, worktreeID, name string) (*PlanSummary, error) {
	var selected *PlanSummary
	for _, view := range []PlanView{PlanViewActive, PlanViewDone, PlanViewArchive} {
		relative := "."
		if view != PlanViewActive {
			relative = string(view)
		}
		file := name + ".md"
		dir := root
		var child *os.Root
		if view != PlanViewActive {
			info, err := root.Lstat(relative)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, err
			}
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return nil, errors.New("plan archive is not a real directory")
			}
			child, err = root.OpenRoot(relative)
			if err != nil {
				return nil, err
			}
			dir = child
		}
		_, err := dir.Lstat(file)
		if errors.Is(err, os.ErrNotExist) {
			if child != nil {
				_ = child.Close()
			}
			continue
		}
		if err != nil {
			if child != nil {
				_ = child.Close()
			}
			return nil, err
		}
		dirScope := scope
		if view != PlanViewActive {
			dirScope = filepath.Join(scope, relative)
		}
		summary, readErr := readPlanSummary(dir, dirScope, file, worktreeID, view != PlanViewActive)
		if child != nil {
			_ = child.Close()
		}
		if readErr != nil {
			return nil, readErr
		}
		if (view == PlanViewDone && summary.Status != plandoc.StatusCompleted) ||
			(view == PlanViewActive && summary.Status == plandoc.StatusCompleted) {
			return nil, errors.New("focused plan status conflicts with its canonical directory")
		}
		if selected != nil {
			return nil, errors.New("focused plan has ambiguous canonical identities")
		}
		selected = &summary
	}
	if selected == nil {
		return nil, &PlanNotFoundError{Name: name}
	}
	return selected, nil
}

func addQueueDiagnostic(preview *PlanQueuePreview, name, path string, err error) {
	preview.DiagnosticCount++
	if len(preview.Diagnostics) >= MaxPlanDiagnosticCount {
		preview.DiagnosticsTruncated = true
		return
	}
	preview.Diagnostics = append(preview.Diagnostics, PlanDiagnostic{Name: name, Path: path, Message: planDiagnosticMessage(err)})
}
