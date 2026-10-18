package tools

import (
	"context"
	"encoding/json"
	"errors"

	"go.mewis.me/codemcp/internal/integrations/codegraph"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
)

func codeGraphProjectContextProviders(runtime *Runtime) ProjectContextProviders {
	providers := ProjectContextProviders{Projections: []projectcontext.IntegrationProjectionProvider{
		codegraph.ProjectContextProjectionProvider(func() (*codegraph.Runtime, error) {
			return runtime.codeGraphRuntimeSnapshot(), nil
		}, runtime.Workspaces),
	}}
	if runtime != nil {
		providers.Semantic = runtime.Semantic
		providers.PlanExecutions = runtime.PlanExecutions
		providers.PlanWorktrees = runtime.PlanWorktrees
		providers.AssessResume = runtime.assessPlanResume
		providers.OnResume = runtime.markPlanResumed
		providers.VerifyPhaseClosure = func(ctx context.Context, previous plandoc.ExecutionBinding) error {
			provider, ok := runtime.planAuthoringProvider().(interface {
				VerifyBoundPhaseCompletion(context.Context, plandoc.ExecutionBinding) error
			})
			if !ok {
				return errors.New("canonical phase verification service unavailable")
			}
			return provider.VerifyBoundPhaseCompletion(ctx, previous)
		}
		providers.ReadmitPhase = func(previous, next plandoc.ExecutionBinding) error {
			if runtime.PlanReadmission != nil {
				return runtime.PlanReadmission(previous, next)
			}
			return nil
		}
		if runtime.Shell != nil {
			providers.WorkspaceCWD = func(workspaceID string) (string, error) {
				status, err := runtime.Shell.Status(workspaceID)
				if err != nil {
					return "", err
				}
				return status.CWD, nil
			}
		}
	}
	return providers
}

func codeGraphToolEntries(runtime *Runtime) map[string]Entry {
	return map[string]Entry{
		codegraph.ToolName: {
			Schema: Schema{
				Name:         codegraph.ToolName,
				Title:        "Explore CodeGraph",
				Description:  "Explore the indexed code graph for an authorized registered workspace project. The tool remains available while CodeGraph is disabled or unavailable and returns actionable state guidance instead of falling back to unrelated search.",
				InputSchema:  json.RawMessage(codegraph.ExploreInputSchema()),
				OutputSchema: json.RawMessage(codegraph.ExploreOutputSchema()),
				Annotations:  ToolAnnotations(RiskRead),
				Capability:   toolCapability(CapabilityDomainCodeGraph),
			},
			Handler: func(ctx context.Context, args map[string]any) (Result, error) {
				if runtime == nil {
					return Result{}, errors.New("tool runtime is unavailable")
				}
				workspaceID, err := requiredString(args, "workspace_id")
				if err != nil {
					return Result{}, err
				}
				query, err := requiredString(args, "query")
				if err != nil {
					return Result{}, err
				}
				projectPath, err := optionalString(args, "path")
				if err != nil {
					return Result{}, err
				}
				state, err := codegraph.Explore(ctx, runtime.codeGraphRuntimeSnapshot(), runtime.Workspaces, codegraph.ExploreInput{
					WorkspaceID: workspaceID,
					Query:       query,
					Path:        projectPath,
				})
				if err != nil {
					return Result{}, err
				}
				return JSONResult(state), nil
			},
		},
	}
}
