package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"go.mewis.me/codemcp/internal/checkpoint"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/integrations/semantic"
	"go.mewis.me/codemcp/internal/memory"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/rules"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/upstream"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

type SkillsListResult struct {
	Skills []skills.Skill `json:"skills"`
	Count  int            `json:"count"`
}

type PathRulesResult struct {
	Path  string       `json:"path"`
	Rules []rules.Rule `json:"rules"`
	Count int          `json:"count"`
}

type RememberResult struct {
	SavedTo string `json:"saved_to"`
	Scope   string `json:"scope"`
	Key     string `json:"key,omitempty"`
	Note    string `json:"note"`
}

type MemoryGetResult struct {
	Entries []memory.Entry `json:"entries"`
	Count   int            `json:"count"`
}

type ForgetResult struct {
	Removed int    `json:"removed"`
	Scope   string `json:"scope"`
	Key     string `json:"key,omitempty"`
}

type MemorySearchMatch struct {
	Scope string  `json:"scope"`
	Key   string  `json:"key,omitempty"`
	Note  string  `json:"note"`
	Score float64 `json:"score"`
}

type MemorySearchResult struct {
	Matches  []MemorySearchMatch   `json:"matches"`
	Count    int                   `json:"count"`
	Semantic *MemorySearchSemantic `json:"semantic,omitempty"`
}

type MemorySearchSemantic struct {
	Used         bool   `json:"used"`
	Fallback     bool   `json:"fallback,omitempty"`
	Provider     string `json:"provider,omitempty"`
	Model        string `json:"model,omitempty"`
	Candidates   int    `json:"candidates,omitempty"`
	InputTokens  int    `json:"input_tokens,omitempty"`
	OutputTokens int    `json:"output_tokens,omitempty"`
}

type OptimizeMemoryResult struct {
	Groups                  []memory.OptimizationGroup `json:"groups"`
	BeforeBytes             int                        `json:"before_bytes"`
	CandidateSavingsBytes   int                        `json:"candidate_savings_bytes"`
	LegacyFormat            bool                       `json:"legacy_format"`
	OptimizationRecommended bool                       `json:"optimization_recommended"`
	DryRun                  bool                       `json:"dry_run"`
}

type ProjectContextMemoryFile = projectcontext.MemoryFile
type ProjectContextGitSummary = projectcontext.GitSummary
type ProjectContextSummary = projectcontext.Summary
type ProjectContextResult = projectcontext.Result

type AgentStatusResult struct {
	PermissionProfile     string         `json:"permission_profile"`
	PermissionDescription string         `json:"permission_description"`
	FullMachineAccess     bool           `json:"full_machine_access"`
	DefaultCWD            string         `json:"default_cwd"`
	MachineRoots          []string       `json:"machine_roots"`
	WorkspaceID           string         `json:"workspace_id"`
	WorkspaceRoot         string         `json:"workspace_root"`
	PID                   int            `json:"pid"`
	Go                    string         `json:"go"`
	Quickstart            []string       `json:"quickstart"`
	Rewind                map[string]any `json:"rewind"`
	UpstreamMCP           map[string]any `json:"upstream_mcp"`
	ToolProfile           string         `json:"tool_profile"`
	ToolCount             int            `json:"tool_count"`
}

type ProjectContextEnvironment func() (bool, int)

type ProjectContextProviders struct {
	Projections        []projectcontext.IntegrationProjectionProvider
	Semantic           semantic.Provider
	PlanExecutions     *plandoc.ExecutionManager
	PlanWorktrees      *plandoc.WorktreeManager
	ReadmitPhase       plandoc.PhaseReadmission
	VerifyPhaseClosure func(context.Context, plandoc.ExecutionBinding) error
	AssessResume       func(context.Context, plandoc.ExecutionBinding) (*projectcontext.PlanResumeSummary, error)
	OnResume           func(plandoc.ExecutionBinding)
	WorkspaceCWD       func(string) (string, error)
	RulesBootstrap     *rulesBootstrapStore
}

func RegisterContextTools(registry *Registry, workspaces *workspace.Manager, checkpoints *checkpoint.Store, environments ...ProjectContextEnvironment) {
	registerContextTools(registry, workspaces, checkpoints, ProjectContextProviders{}, environments...)
}

func registerContextTools(registry *Registry, workspaces *workspace.Manager, checkpoints *checkpoint.Store, providers ProjectContextProviders, environments ...ProjectContextEnvironment) {
	bootstrap := providers.RulesBootstrap
	if bootstrap == nil {
		bootstrap = newRulesBootstrapStore(nil)
	}
	memoryStore := memory.NewWorkspaceStore(memory.DefaultRoot(), workspaces)
	memoryIndex := memory.NewHybridIndex(memory.NewLocalEmbedder(), memory.DefaultHybridWeights())
	memoryLifecycle := memory.NewIndexLifecycle(memoryStore, memoryIndex)
	contextService := projectcontext.NewService(projectcontext.ServiceOptions{
		Workspaces:  workspaces,
		MemoryStore: &memoryStore,
		ToolInventory: func(ctx context.Context) instructioncontext.ToolInventory {
			snapshot, ok := EffectiveToolSnapshotFromContext(ctx)
			if !ok {
				snapshot = EffectiveToolSnapshot{Profile: "full", Schemas: registry.ListSchemas()}
			}
			return InstructionToolInventory(snapshot)
		},
		IntegrationProjectionProviders: append([]projectcontext.IntegrationProjectionProvider(nil), providers.Projections...),
		Semantic:                       providers.Semantic,
	})
	planExecutions := providers.PlanExecutions
	if planExecutions == nil {
		planExecutions = plandoc.NewExecutionManager()
	}
	planWorktrees := providers.PlanWorktrees
	if planWorktrees == nil {
		planWorktrees = plandoc.NewWorktreeManager()
	}
	register := func(domain, name, title, description, input, output string, risk Risk, handler Handler) {
		registry.MustRegister(name, Schema{
			Name: name, Title: title, Description: description,
			InputSchema: json.RawMessage(input), OutputSchema: json.RawMessage(output), Annotations: ToolAnnotations(risk), Capability: toolCapability(domain),
		}, handler)
	}
	registerRulesBootstrapTools(registry, workspaces, bootstrap)

	register(CapabilityDomainSkills, "list_skills", "List Skills", "List project skills and activation descriptions across supported agent providers.", workspaceOnlySchema(``), `{"type":"object","properties":{"skills":{"type":"array","items":{"type":"object","additionalProperties":true}},"count":{"type":"integer"}},"required":["skills","count"],"additionalProperties":false}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		home, _ := os.UserHomeDir()
		values, err := skills.DiscoverWithUser(item.Path, home, instructionpolicy.DefaultConfig())
		if err != nil {
			return Result{}, err
		}
		return JSONResult(SkillsListResult{Skills: values, Count: len(values)}), nil
	})

	register(CapabilityDomainSkills, "load_skill", "Load Skill", "Load one skill's complete instructions by exact name returned from list_skills.", workspaceOnlySchema(`"name":{"type":"string"},"max_bytes":{"type":"integer","minimum":1,"maximum":500000,"default":200000},`), `{"type":"object","properties":{"skill":{"type":"object","additionalProperties":true},"content":{"type":"string"},"truncated":{"type":"boolean"}},"required":["skill","content","truncated"],"additionalProperties":false}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		name, err := requiredString(args, "name")
		if err != nil {
			return Result{}, err
		}
		maxBytes, err := optionalInt(args, "max_bytes", 200_000, 1, 500_000)
		if err != nil {
			return Result{}, err
		}
		home, _ := os.UserHomeDir()
		value, err := skills.LoadWithUser(item.Path, home, name, maxBytes, instructionpolicy.DefaultConfig())
		if err != nil {
			return Result{}, err
		}
		if !skills.IsBuiltin(value.Skill) {
			if _, err := workspaces.ResolvePath(item.ID, item.Path, value.Skill.Path, true); err != nil && !withinDirectory(configformat.RootPath(), value.Skill.Path) {
				return Result{}, fmt.Errorf("skill path: %w", err)
			}
		}
		return JSONResult(value), nil
	})

	register(CapabilityDomainContext, "project_context", "Project Context", "Build the complete workspace instruction context with environment, Git, selected memory, rules, skills, bounded worktree-scoped plan summaries, and ready-to-use instructions. Active plans are returned by default; set plan_view=done for completed plans or plan_view=archive for permanently abandoned read-only plans. Plan discovery is scoped to the resolved Git worktree: explicit path wins, otherwise the persisted shell cwd is used when available. V2 compact summaries include bounded overview, task and acceptance counts, and next_action; exact plan_name selects a separately bounded phase/task tree. Optional plan_task_id with plan_name returns only the requested task\u0027s bounded semantic Markdown details. Truncation and invalid-plan diagnostics are explicit; incomplete scans never infer an active plan. plan_execution=true is valid only for active plans and binds the selected current next phase to trusted runtime identity, workspace, and worktree until terminal completion handling. A refresh with plan_execution=true preserves an existing closed binding by default, so agent_complete can verify the closed phase. Only continue_next_phase=true with plan_execution=true explicitly requests next-phase readmission after a closed V2 until_timeout phase, subject to canonical scheduler, closure verification and receipt checks; V1 and phase_by_phase never rebind within the same session. MCP session identity is preferred; trusted agent correlation is used when the transport does not expose a session ID. Omitted response_mode defaults to lazy_rules when the trusted tool snapshot includes load_rules and ack_rules, otherwise full. response_mode=full preserves legacy JSON; manifest/delta use SHA256 block revisions and compact structured results. Explicit lazy_rules omits rule bodies with compact structured output; negotiated auto-lazy_rules includes JSON text for compatibility. Negotiated sessions require strict load_rules/ack_rules gating. strict_rules=true opts into mandatory per-session load_rules/ack_rules receipts before workspace mutations; strict mode cannot be disabled in that session. The concise current rules manifest is returned under _meta.rules_bootstrap.", workspaceOnlySchema(projectContextSchemaFields()), `{"type":"object","properties":{"root":{"type":"string"},"workspace_id":{"type":"string"},"instruction_context":{"type":"object","additionalProperties":true},"summary":{"type":"object","additionalProperties":true}},"required":["root","workspace_id","instruction_context","summary"],"additionalProperties":false}`, RiskRead, func(ctx context.Context, args map[string]any) (Result, error) {
		defaults := projectcontext.DefaultOptions()
		responseModeText, err := optionalString(args, "response_mode")
		if err != nil {
			return Result{}, err
		}
		_, explicitMode := args["response_mode"]
		if explicitMode && responseModeText == "" {
			return Result{}, errors.New("response_mode must be full, manifest, delta or lazy_rules")
		}
		negotiatedRules := rulesBootstrapNegotiated(ctx)
		autoLazyRules := !explicitMode && negotiatedRules
		responseMode := instructioncontext.ResponseMode(responseModeText)
		if responseMode == "" {
			if autoLazyRules {
				responseMode = instructioncontext.ResponseLazyRules
			} else {
				responseMode = instructioncontext.ResponseFull
			}
		}
		switch responseMode {
		case instructioncontext.ResponseFull, instructioncontext.ResponseManifest, instructioncontext.ResponseDelta, instructioncontext.ResponseLazyRules:
		default:
			return Result{}, fmt.Errorf("invalid response_mode %q: expected full, manifest, delta or lazy_rules", responseMode)
		}
		knownBlockRevisions, err := projectContextKnownBlockRevisions(args)
		if err != nil {
			return Result{}, err
		}
		if responseMode != instructioncontext.ResponseDelta && len(knownBlockRevisions) > 0 {
			return Result{}, errors.New("known_block_revisions is only supported with response_mode=delta")
		}
		requestedStrictRules, err := optionalBool(args, "strict_rules", false)
		if err != nil {
			return Result{}, err
		}
		strictRules := requestedStrictRules || negotiatedRules || responseMode == instructioncontext.ResponseLazyRules
		if bootstrap.identity(ctx) == "" {
			if autoLazyRules && !requestedStrictRules {
				strictRules = false
			} else if strictRules {
				return Result{}, errors.New("strict_rules requires a trusted session identity")
			}
		}
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		pathValue, err := optionalString(args, "path")
		if err != nil {
			return Result{}, err
		}
		if strings.TrimSpace(pathValue) == "" && providers.WorkspaceCWD != nil {
			if cwd, cwdErr := providers.WorkspaceCWD(item.ID); cwdErr == nil && withinDirectory(item.Path, cwd) {
				pathValue = cwd
			}
		}
		memoryQuery, err := optionalString(args, "memory_query")
		if err != nil {
			return Result{}, err
		}
		planName, err := optionalString(args, "plan_name")
		if err != nil {
			return Result{}, err
		}
		planTaskID, err := optionalString(args, "plan_task_id")
		if err != nil {
			return Result{}, err
		}
		planViewValue, err := optionalString(args, "plan_view")
		if err != nil {
			return Result{}, err
		}
		planView, err := projectcontext.NormalizePlanView(planViewValue)
		if err != nil {
			return Result{}, err
		}
		planExecution, err := optionalBool(args, "plan_execution", false)
		if err != nil {
			return Result{}, err
		}
		if strictRules && planExecution && !bootstrap.strict(ctx, item.ID) {
			return Result{}, errors.New("strict_rules must first be enabled by project_context without plan_execution; call load_rules and ack_rules before binding a plan")
		}
		continueNextPhase, err := optionalBool(args, "continue_next_phase", false)
		if err != nil {
			return Result{}, err
		}
		if continueNextPhase && !planExecution {
			return Result{}, errors.New("continue_next_phase requires plan_execution=true")
		}
		if planExecution && planView != projectcontext.PlanViewActive {
			return Result{}, errors.New("plan_execution requires plan_view=active")
		}
		maxMemoryEntries, err := optionalInt(args, "max_memory_entries", defaults.MaxMemoryEntries, projectcontext.MinMemoryEntries, projectcontext.MaxMemoryEntries)
		if err != nil {
			return Result{}, err
		}
		maxMemoryBytes, err := optionalInt(args, "max_memory_bytes", defaults.MaxMemoryBytes, projectcontext.MinMemoryBytes, projectcontext.MaxMemoryBytes)
		if err != nil {
			return Result{}, err
		}
		maxInstructionBytes, err := optionalInt(args, "max_instruction_bytes", defaults.MaxInstructionBytes, projectcontext.MinInstructionBytes, projectcontext.MaxInstructionBytes)
		if err != nil {
			return Result{}, err
		}
		maxSectionBytes, err := optionalInt(args, "max_section_bytes", defaults.MaxSectionBytes, projectcontext.MinSectionBytes, projectcontext.MaxSectionBytes)
		if err != nil {
			return Result{}, err
		}
		maxLinesPerSection, err := optionalInt(args, "max_lines_per_section", defaults.MaxLinesPerSection, projectcontext.MinLinesPerSection, projectcontext.MaxLinesPerSection)
		if err != nil {
			return Result{}, err
		}
		includeGit, err := optionalBool(args, "include_git", defaults.IncludeGit)
		if err != nil {
			return Result{}, err
		}
		includeMemory, err := optionalBool(args, "include_memory", defaults.IncludeMemory)
		if err != nil {
			return Result{}, err
		}
		includeSkills, err := optionalBool(args, "include_skills", defaults.IncludeSkills)
		if err != nil {
			return Result{}, err
		}
		value, err := contextService.Build(ctx, item.ID, projectcontext.Options{
			Path: pathValue, MaxInstructionBytes: maxInstructionBytes, MaxSectionBytes: maxSectionBytes, MaxLinesPerSection: maxLinesPerSection,
			MemoryQuery: memoryQuery, MaxMemoryEntries: maxMemoryEntries, MaxMemoryBytes: maxMemoryBytes,
			IncludeGit: includeGit, IncludeMemory: includeMemory, IncludeSkills: includeSkills, PlanName: planName, PlanTaskID: planTaskID, PlanView: planView,
			ResponseMode: responseMode, KnownBlockRevisions: knownBlockRevisions,
			BackgroundWork: projectBackgroundCapabilities(ctx),
		})
		if err != nil {
			return Result{}, err
		}
		snapshot, err := buildRulesSnapshot(workspaces, item.ID, value.Root, "")
		if err != nil {
			return Result{}, fmt.Errorf("rules snapshot: %w", err)
		}
		if planExecution && (strictRules || bootstrap.strict(ctx, item.ID)) {
			_, acknowledged := bootstrap.receipt(ctx, snapshot)
			if !acknowledged {
				return Result{}, errors.New("rules acknowledgement required before binding a plan: call load_rules and ack_rules for this workspace")
			}
		}
		finish := func() (Result, error) {
			var result Result
			if responseMode == instructioncontext.ResponseFull || autoLazyRules {
				result = JSONResult(value)
			} else {
				result = CompactJSONResult(value)
			}
			if result.IsError {
				return result, nil
			}
			if err := bootstrap.activate(ctx, item.ID, item.Path, value.Root, strictRules); err != nil {
				return Result{}, err
			}
			result.Meta = map[string]any{"rules_bootstrap": bootstrap.manifest(ctx, snapshot)}
			return result, nil
		}
		sessionKey := planExecutionSessionKey(ctx)
		if sessionKey != "" {
			if err := planWorktrees.Bind(sessionKey, plandoc.WorktreeBinding{
				WorkspaceID: item.ID,
				WorktreeID:  value.Summary.Plans.WorktreeID,
			}); err != nil {
				return Result{}, err
			}
		}
		if planExecution {
			if sessionKey == "" {
				return Result{}, errors.New("plan_execution requires trusted runtime identity")
			}
			previous, exists := planExecutions.LookupWorktree(sessionKey, item.ID, value.Summary.Plans.WorktreeID)
			if continueNextPhase && (!exists || !previous.Closed) {
				return Result{}, errors.New("continue_next_phase requires an existing closed phase binding")
			}
			if exists && previous.Closed && !continueNextPhase {
				if err := planExecutions.AssertWorktreeLease(sessionKey, item.ID, value.Summary.Plans.WorktreeID); err != nil {
					return Result{}, err
				}
				value.Summary.PlanExecution = &previous
				return finish()
			}
			target, err := planExecutionTarget(value.Summary.Plans)
			if err != nil {
				return Result{}, err
			}
			if continueNextPhase && (previous.SchemaVersion != plandoc.V2SchemaVersion || target.ExecutionMode != plandoc.ExecutionUntilTimeout) {
				return Result{}, fmt.Errorf("%w: continue_next_phase requires a closed V2 until_timeout binding", plandoc.ErrExecutionBindingConflict)
			}
			requested := plandoc.ExecutionBinding{
				WorkspaceID: item.ID, WorktreeID: value.Summary.Plans.WorktreeID,
				PlanName: target.Name, BaselineContentID: target.ContentID,
				SchemaVersion:   target.SchemaVersion,
				CompletedPhases: target.CompletedPhaseCount,
			}
			if target.NextPhase != nil {
				requested.Phase = plandoc.Phase{ID: target.NextPhase.ID, Title: target.NextPhase.Title}
			} else {
				requested.TerminalAcceptance = true
				requested.Phase = plandoc.Phase{ID: plandoc.TerminalAcceptanceBindingID, Title: plandoc.TerminalAcceptanceBindingTitle}
			}
			if target.SchemaVersion == plandoc.V2SchemaVersion {
				requested.SchedulingFingerprint = target.Scheduling.Fingerprint()
			}
			var binding plandoc.ExecutionBinding
			if !exists || previous.Closed {
				leases := []projectcontext.PlanQueueLease{}
				for _, owner := range planExecutions.WorktreeBindings(item.ID, requested.WorktreeID) {
					if exists && previous.Closed && owner.PlanName == previous.PlanName && owner.PhaseID == previous.Phase.ID {
						continue
					}
					leases = append(leases, projectcontext.PlanQueueLease{PlanName: owner.PlanName, PhaseID: owner.PhaseID, Closed: owner.Closed})
				}
				var preview projectcontext.PlanQueuePreview
				var previewErr error
				if exists && previous.Closed {
					if err := planExecutions.AssertWorktreeLease(sessionKey, item.ID, requested.WorktreeID); err != nil {
						return Result{}, err
					}
					preview, previewErr = projectcontext.PreviewPlanQueueForBoundSession(item.Path, requested.WorktreeID, target.Name, leases)
				} else {
					preview, previewErr = projectcontext.PreviewPlanQueue(item.Path, requested.WorktreeID, target.Name, leases)
				}
				if previewErr != nil {
					return Result{}, previewErr
				}
				ready := false
				for _, candidate := range preview.Candidates {
					if candidate.Name == target.Name && candidate.Eligible && candidate.ContentID == target.ContentID {
						ready = true
					}
				}
				if !preview.ScanComplete || !ready || !preview.AdmissionAllowed {
					if preview.ScanComplete && len(preview.ActiveBindings) > 0 {
						return Result{}, fmt.Errorf("%w: %w", plandoc.ErrExecutionBindingConflict, plandoc.ErrExecutionWorktreeBusy)
					}
					return Result{}, fmt.Errorf("%w: canonical worktree queue denies phase admission: %s", plandoc.ErrExecutionBindingConflict, preview.RecommendationReason)
				}
				if exists && previous.Closed {
					decision, assessErr := projectcontext.AssessPhasePreemption(preview, previous.PlanName, true)
					if assessErr != nil {
						return Result{}, assessErr
					}
					if decision.RequiredAtBoundary {
						return Result{}, fmt.Errorf("%w: priority handoff to urgent %q requires verified safe boundary and agent_complete before a new phase can bind", plandoc.ErrExecutionBindingConflict, decision.UrgentPlan)
					}
				} else if err := projectcontext.EnforceUrgentFirst(preview, target.Name); err != nil {
					return Result{}, fmt.Errorf("%w: %v", plandoc.ErrExecutionBindingConflict, err)
				}
			}
			if exists && previous.Closed {
				closure := providers.VerifyPhaseClosure
				if closure == nil {
					return Result{}, errors.New("canonical phase closure verifier is unavailable")
				}
				if err := planExecutions.AssertWorktreeLease(sessionKey, item.ID, requested.WorktreeID); err != nil {
					return Result{}, err
				}
				if err := closure(ctx, previous); err != nil {
					return Result{}, fmt.Errorf("canonical phase closure receipt denied: %w", err)
				}
				receipt, receiptErr := planExecutions.VerifiedPhaseClosureReceipt(sessionKey, item.ID, requested.WorktreeID)
				if receiptErr != nil {
					return Result{}, receiptErr
				}
				value.Summary.PhaseClosureReceipt = receipt
				admit := providers.ReadmitPhase
				if admit == nil {
					admit = func(previous, next plandoc.ExecutionBinding) error { return nil }
				}
				binding, err = planExecutions.RebindClosedV2(sessionKey, requested, target.ExecutionMode, admit)
			} else {
				var resume *projectcontext.PlanResumeSummary
				if providers.AssessResume != nil {
					resume, err = providers.AssessResume(ctx, requested)
				}
				if err != nil {
					return Result{}, fmt.Errorf("%w: resume revalidation: %v", plandoc.ErrExecutionBindingConflict, err)
				}
				binding, err = planExecutions.BindScoped(sessionKey, requested, workspacestate.New(item.Path).Root())
				if err == nil && resume != nil {
					value.Summary.PlanResume = resume
					if providers.OnResume != nil {
						providers.OnResume(binding)
					}
				}
			}
			if err != nil {
				return Result{}, err
			}
			value.Summary.PlanExecution = &binding
			if exists && !previous.Closed && target.SchemaVersion == plandoc.V2SchemaVersion {
				leases := []projectcontext.PlanQueueLease{}
				for _, owner := range planExecutions.WorktreeBindings(item.ID, requested.WorktreeID) {
					leases = append(leases, projectcontext.PlanQueueLease{PlanName: owner.PlanName, PhaseID: owner.PhaseID, Closed: owner.Closed})
				}
				preview, previewErr := projectcontext.PreviewPlanQueue(item.Path, requested.WorktreeID, target.Name, leases)
				if previewErr != nil {
					return Result{}, previewErr
				}
				if !preview.ScanComplete {
					return Result{}, errors.New("canonical scheduling graph changed while a phase is active")
				}
				value.Summary.PhasePreemption = preview.Preemption
			}
		}
		return finish()
	})

	register(CapabilityDomainRuntime, "agent_status", "Agent Status", "Show workspace permissions, runtime, rewind config, upstream configuration, and tool runtime status.", workspaceOnlySchema(``), `{"type":"object","additionalProperties":true}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, cwd, err := workspaceLocation(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		upstreamManager := upstream.NewManager(upstream.NewStore(upstream.Path()))
		servers := []upstream.Server{}
		if err := upstreamManager.Load(); err == nil {
			servers = upstreamManager.List()
		}
		roots, err := workspaces.EffectiveRoots(item.ID)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(AgentStatusResult{
			PermissionProfile:     "workspace-bound+allow-dirs",
			PermissionDescription: "local tools may operate inside the workspace root plus explicitly allowed global/workspace directories; mutating shell commands remain fail-closed",
			FullMachineAccess:     false,
			DefaultCWD:            cwd,
			MachineRoots:          roots,
			WorkspaceID:           item.ID,
			WorkspaceRoot:         item.Path,
			PID:                   os.Getpid(),
			Go:                    runtime.Version(),
			Quickstart: []string{
				"Register one workspace and pass its workspace_id to local tools.",
				"Filesystem and git paths resolve from the registered workspace root; shell commands use the persisted shell cwd.",
				"Read before editing; use apply_patch/edit_file for deterministic changes.",
				"Use workspace_status to inspect workspace root, shell cwd, and allowed directories.",
				"Use rewind to list, preview, or restore automatic file checkpoints.",
			},
			Rewind: checkpoints.Config(item.ID),
			UpstreamMCP: map[string]any{
				"config_path": upstream.Path(),
				"servers":     servers,
			},
			ToolProfile: "full",
			ToolCount:   len(registry.ListSchemas()),
		}), nil
	})

	register(CapabilityDomainMemory, "remember", "Remember", "Upsert one canonical cross-session memory entry by scope and optional child key. Omit key for a scope-level note; a key equal to scope is normalized to no child key for compatibility. Read existing memory first and submit the complete canonical replacement note.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"scope":{"type":"string"},"key":{"type":"string"},"note":{"type":"string"}},"required":["workspace_id","scope","note"],"additionalProperties":false}`, `{"type":"object","properties":{"saved_to":{"type":"string"},"scope":{"type":"string"},"key":{"type":"string"},"note":{"type":"string"}},"required":["saved_to","scope","note"],"additionalProperties":false}`, RiskEdit, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		scope, err := requiredString(args, "scope")
		if err != nil {
			return Result{}, err
		}
		key, err := optionalString(args, "key")
		if err != nil {
			return Result{}, err
		}
		note, err := requiredString(args, "note")
		if err != nil {
			return Result{}, err
		}
		path, err := memoryStore.Upsert(item.ID, scope, key, note)
		if err != nil {
			return Result{}, err
		}
		_ = memoryLifecycle.Ensure(item.ID)
		resultKey := strings.TrimSpace(key)
		if strings.EqualFold(strings.TrimSpace(scope), resultKey) {
			resultKey = ""
		}
		return JSONResult(RememberResult{SavedTo: path, Scope: strings.TrimSpace(scope), Key: resultKey, Note: strings.TrimSpace(note)}), nil
	})

	register(CapabilityDomainMemory, "memory_get", "Memory Get", "Read canonical cross-session memory entries. Omit filters for all entries, set scope for all entries in one scope, or set scope and key for one exact child entry. A repeated scope key addresses the scope-level note for compatibility.", workspaceOnlySchema(`"scope":{"type":"string"},"key":{"type":"string"},`), `{"type":"object","properties":{"entries":{"type":"array","items":{"type":"object","properties":{"scope":{"type":"string"},"key":{"type":"string"},"note":{"type":"string"}},"required":["scope","note"],"additionalProperties":false}},"count":{"type":"integer"}},"required":["entries","count"],"additionalProperties":false}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		scope, err := optionalString(args, "scope")
		if err != nil {
			return Result{}, err
		}
		key, err := optionalString(args, "key")
		if err != nil {
			return Result{}, err
		}
		entries, err := memoryStore.Get(item.ID, scope, key)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(MemoryGetResult{Entries: entries, Count: len(entries)}), nil
	})

	register(CapabilityDomainMemory, "forget", "Forget", "Remove canonical cross-session memory by exact scope and optional key. Scope only removes the entire scope; fuzzy deletion is not supported.", workspaceOnlySchema(`"scope":{"type":"string"},"key":{"type":"string"},`), `{"type":"object","properties":{"removed":{"type":"integer"},"scope":{"type":"string"},"key":{"type":"string"}},"required":["removed","scope"],"additionalProperties":false}`, RiskDestructive, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		scope, err := requiredString(args, "scope")
		if err != nil {
			return Result{}, err
		}
		key, err := optionalString(args, "key")
		if err != nil {
			return Result{}, err
		}
		removed, _, err := memoryStore.Remove(item.ID, scope, key)
		if err != nil {
			return Result{}, err
		}
		_ = memoryLifecycle.Ensure(item.ID)
		resultKey := strings.TrimSpace(key)
		if strings.EqualFold(strings.TrimSpace(scope), resultKey) {
			resultKey = ""
		}
		return JSONResult(ForgetResult{Removed: removed, Scope: strings.TrimSpace(scope), Key: resultKey}), nil
	})

	register(CapabilityDomainMemory, "memory_search", "Memory Search", "Search canonical cross-session memory by relevance with optional scope filtering. Child-key matches rank above scope and note matches; scope-level entries have no key.", workspaceOnlySchema(`"query":{"type":"string"},"scope":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":50,"default":5},`), `{"type":"object","properties":{"matches":{"type":"array","items":{"type":"object","properties":{"scope":{"type":"string"},"key":{"type":"string"},"note":{"type":"string"},"score":{"type":"number"}},"required":["scope","note","score"],"additionalProperties":false}},"count":{"type":"integer"},"semantic":{"type":"object","additionalProperties":true}},"required":["matches","count"],"additionalProperties":false}`, RiskRead, func(ctx context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		query, err := requiredString(args, "query")
		if err != nil {
			return Result{}, err
		}
		scope, err := optionalString(args, "scope")
		if err != nil {
			return Result{}, err
		}
		limit, err := optionalInt(args, "limit", 5, 1, 50)
		if err != nil {
			return Result{}, err
		}
		if err := memoryLifecycle.Ensure(item.ID); err != nil {
			return Result{}, err
		}
		searchLimit := limit
		if providers.Semantic != nil {
			searchLimit = min(limit*semantic.NativeOversample, semantic.MaxRerankCandidates)
		}
		found, err := memoryIndex.Search(item.ID, memory.Query{Text: query, Scope: scope, Limit: searchLimit})
		if err != nil {
			return Result{}, err
		}
		order := make([]int, len(found))
		for index := range order {
			order[index] = index
		}
		var semanticSummary *MemorySearchSemantic
		if providers.Semantic != nil && len(found) > 0 {
			candidates := make([]semantic.MemoryCandidate, len(found))
			for index, match := range found {
				candidates[index] = semantic.MemoryCandidate{Scope: match.Entry.Scope, Key: match.Entry.Key, Note: match.Entry.Note}
			}
			semanticOrder, metadata := semantic.RerankMemory(ctx, providers.Semantic, "memory_search", query, candidates)
			order = semanticOrder
			semanticSummary = &MemorySearchSemantic{
				Used: metadata.Used, Fallback: metadata.Fallback, Provider: metadata.Provider, Model: metadata.Model,
				Candidates: metadata.Candidates, InputTokens: metadata.InputTokens, OutputTokens: metadata.OutputTokens,
			}
		}
		if len(order) > limit {
			order = order[:limit]
		}
		matches := make([]MemorySearchMatch, 0, len(order))
		for _, index := range order {
			match := found[index]
			matches = append(matches, MemorySearchMatch{Scope: match.Entry.Scope, Key: match.Entry.Key, Note: match.Entry.Note, Score: match.Score})
		}
		return JSONResult(MemorySearchResult{Matches: matches, Count: len(matches), Semantic: semanticSummary}), nil
	})

	register(CapabilityDomainMemory, "optimize_memory", "Optimize Memory", "Analyze canonical memory for legacy format, oversized notes, fragmented keys, and high-overlap candidates. This phase is analysis-only and never rewrites semantic memory; reconcile candidates with remember/forget.", workspaceOnlySchema(`"scope":{"type":"string"},"dry_run":{"type":"boolean","default":true},`), `{"type":"object","properties":{"groups":{"type":"array","items":{"type":"object","additionalProperties":true}},"before_bytes":{"type":"integer"},"candidate_savings_bytes":{"type":"integer"},"legacy_format":{"type":"boolean"},"optimization_recommended":{"type":"boolean"},"dry_run":{"type":"boolean"}},"required":["groups","before_bytes","candidate_savings_bytes","legacy_format","optimization_recommended","dry_run"],"additionalProperties":false}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		scope, err := optionalString(args, "scope")
		if err != nil {
			return Result{}, err
		}
		if _, err := optionalBool(args, "dry_run", true); err != nil {
			return Result{}, err
		}
		analysis, err := memoryStore.Analyze(item.ID, scope)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(OptimizeMemoryResult{Groups: analysis.Groups, BeforeBytes: analysis.BeforeBytes, CandidateSavingsBytes: analysis.CandidateSavingsBytes, LegacyFormat: analysis.LegacyFormat, OptimizationRecommended: analysis.OptimizationRecommended, DryRun: true}), nil
	})

	register(CapabilityDomainRules, "load_path_rules", "Load Path Rules", "Load path-scoped rules from CodeMCP-native and compatible dynamic provider rule sources.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"path":{"type":"string"}},"required":["workspace_id","path"],"additionalProperties":false}`, `{"type":"object","properties":{"path":{"type":"string"},"rules":{"type":"array","items":{"type":"object","additionalProperties":true}},"count":{"type":"integer"}},"required":["path","rules","count"],"additionalProperties":false}`, RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
		item, cwd, err := workspaceLocation(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		pathValue, err := requiredString(args, "path")
		if err != nil {
			return Result{}, err
		}
		target, err := workspaces.ResolvePath(item.ID, cwd, pathValue, false)
		if err != nil {
			return Result{}, err
		}
		home, _ := os.UserHomeDir()
		values, err := rules.LoadForFileWithUser(item.Path, target, home, instructionpolicy.DefaultConfig())
		if err != nil {
			return Result{}, err
		}
		for _, rule := range values {
			if _, err := workspaces.ResolvePath(item.ID, item.Path, rule.Path, true); err != nil && !withinDirectory(configformat.RootPath(), rule.Path) {
				return Result{}, fmt.Errorf("rule path: %w", err)
			}
		}
		return JSONResult(PathRulesResult{Path: target, Rules: values, Count: len(values)}), nil
	})
}

func InstructionToolInventory(snapshot EffectiveToolSnapshot) instructioncontext.ToolInventory {
	profile := strings.TrimSpace(snapshot.Profile)
	if profile == "" {
		profile = "full"
	}
	index := GroupCapabilities(snapshot.Schemas)
	groups := make([]instructioncontext.ToolCapabilityGroup, len(index.Groups))
	for position, group := range index.Groups {
		groups[position] = instructioncontext.ToolCapabilityGroup{
			Domain: group.Domain, Tools: append([]string(nil), group.Tools...), Truncated: group.Truncated,
		}
	}
	return instructioncontext.ToolInventory{
		Profile: instructioncontext.ToolProfile{Name: profile, Count: index.TotalTools},
		Capabilities: &instructioncontext.ToolCapabilities{
			Groups: groups, TotalTools: index.TotalTools, IncludedTools: index.IncludedTools, Truncated: index.Truncated,
		},
	}
}

func projectBackgroundCapabilities(ctx context.Context) instructioncontext.BackgroundWorkCapabilities {
	capabilities := BackgroundCapabilitiesFromContext(ctx)
	return instructioncontext.BackgroundWorkCapabilities{
		TaskObservation: capabilities.TaskObservation, ServerNotification: capabilities.ServerNotification,
		ModelContinuation: capabilities.ModelContinuation, InFlightSteering: capabilities.InFlightSteering,
	}
}

func withinDirectory(root, path string) bool {
	root, path = strings.TrimSpace(root), strings.TrimSpace(path)
	if root == "" || path == "" {
		return false
	}
	relative, err := filepath.Rel(filepath.Clean(root), filepath.Clean(path))
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}

func workspaceOnlySchema(extra string) string {
	extra = strings.TrimSpace(extra)
	if extra != "" {
		extra = "," + strings.TrimSuffix(extra, ",")
	}
	return `{"type":"object","properties":{"workspace_id":{"type":"string"}` + extra + `},"required":["workspace_id"],"additionalProperties":false}`
}

func projectContextKnownBlockRevisions(args map[string]any) (map[string]string, error) {
	value, exists := args["known_block_revisions"]
	if !exists {
		return nil, nil
	}
	switch value.(type) {
	case map[string]any, map[string]string:
	default:
		return nil, errors.New("known_block_revisions must be an object of block titles to SHA256 revisions")
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("known_block_revisions: %w", err)
	}
	var known map[string]string
	if err := json.Unmarshal(data, &known); err != nil {
		return nil, fmt.Errorf("known_block_revisions: %w", err)
	}
	for title, revision := range known {
		if strings.TrimSpace(title) == "" || len(revision) != 71 || !strings.HasPrefix(revision, "sha256:") || strings.Trim(revision[7:], "0123456789abcdef") != "" {
			return nil, fmt.Errorf("invalid known_block_revisions entry for %q: expected sha256: followed by 64 lowercase hex digits", title)
		}
	}
	return known, nil
}

func projectContextSchemaFields() string {
	defaults := projectcontext.DefaultOptions()
	return fmt.Sprintf(`"strict_rules":{"type":"boolean","default":false,"description":"Enable rules acknowledgement enforcement for this trusted session and workspace; cannot be disabled within the session."},"response_mode":{"type":"string","enum":["full","manifest","delta","lazy_rules"],"description":"Omitted mode selects strict text-compatible lazy_rules for negotiated load_rules/ack_rules clients, otherwise full; explicit full preserves legacy JSON, manifest/delta use block revisions, and explicit lazy_rules omits rule bodies in compact structured output."},"known_block_revisions":{"type":"object","additionalProperties":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"description":"Block title to SHA256 revision cache hints, only for response_mode=delta; never authorizes rules acknowledgement."},"path":{"type":"string"},"memory_query":{"type":"string"},"plan_name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"plan_task_id":{"type":"string","minLength":1,"maxLength":40,"description":"Request bounded semantic Markdown details for exactly this V2 task; requires plan_name."},"plan_view":{"type":"string","enum":["active","done","archive"],"default":"active"},"plan_execution":{"type":"boolean","default":false},"continue_next_phase":{"type":"boolean","default":false,"description":"Requires plan_execution=true and an existing closed V2 until_timeout binding; explicitly request next-phase scheduler readmission instead of retaining the closed phase."},"max_memory_entries":{"type":"integer","minimum":%d,"maximum":%d,"default":%d},"max_memory_bytes":{"type":"integer","minimum":%d,"maximum":%d,"default":%d},"max_instruction_bytes":{"type":"integer","minimum":%d,"maximum":%d,"default":%d},"max_section_bytes":{"type":"integer","minimum":%d,"maximum":%d,"default":%d},"max_lines_per_section":{"type":"integer","minimum":%d,"maximum":%d,"default":%d},"include_git":{"type":"boolean","default":%t},"include_memory":{"type":"boolean","default":%t},"include_skills":{"type":"boolean","default":%t},`,
		projectcontext.MinMemoryEntries, projectcontext.MaxMemoryEntries, defaults.MaxMemoryEntries,
		projectcontext.MinMemoryBytes, projectcontext.MaxMemoryBytes, defaults.MaxMemoryBytes,
		projectcontext.MinInstructionBytes, projectcontext.MaxInstructionBytes, defaults.MaxInstructionBytes,
		projectcontext.MinSectionBytes, projectcontext.MaxSectionBytes, defaults.MaxSectionBytes,
		projectcontext.MinLinesPerSection, projectcontext.MaxLinesPerSection, defaults.MaxLinesPerSection,
		defaults.IncludeGit, defaults.IncludeMemory, defaults.IncludeSkills,
	)
}

func planExecutionTarget(plans projectcontext.PlanContext) (projectcontext.PlanSummary, error) {
	var target *projectcontext.PlanSummary
	if plans.Selected != nil {
		target = plans.Selected
	} else if plans.Inferred != nil {
		target = plans.Inferred
	}
	if target == nil {
		switch {
		case plans.DiagnosticCount > 0:
			return projectcontext.PlanSummary{}, errors.New("plan execution requires plan discovery without diagnostics")
		case plans.SummariesTruncated || plans.DiagnosticsTruncated || !plans.ScanComplete:
			return projectcontext.PlanSummary{}, errors.New("plan execution requires complete plan discovery")
		case plans.NonCompletedCount > 1:
			return projectcontext.PlanSummary{}, errors.New("plan execution requires an exact plan_name when multiple non-completed plans exist")
		default:
			return projectcontext.PlanSummary{}, errors.New("plan execution requires a non-completed plan")
		}
	}
	if target.Status == plandoc.StatusCompleted {
		return projectcontext.PlanSummary{}, fmt.Errorf("plan %q has already completed final acceptance", target.Name)
	}
	if target.NextPhase == nil && (target.SchemaVersion != plandoc.V2SchemaVersion ||
		target.NextAction == nil || target.NextAction.Kind != plandoc.V2ActionTerminalAcceptance ||
		target.CompletedPhaseCount != target.PhaseCount) {
		return projectcontext.PlanSummary{}, fmt.Errorf("plan %q has no pending phase or final acceptance to execute", target.Name)
	}
	return *target, nil
}

func workspaceFromArgs(workspaces *workspace.Manager, args map[string]any) (workspace.Workspace, error) {
	workspaceID, err := requiredString(args, "workspace_id")
	if err != nil {
		return workspace.Workspace{}, err
	}
	return workspaces.Get(workspaceID)
}

func workspaceLocation(workspaces *workspace.Manager, args map[string]any) (workspace.Workspace, string, error) {
	item, err := workspaceFromArgs(workspaces, args)
	if err != nil {
		return workspace.Workspace{}, "", err
	}
	return item, item.Path, nil
}
