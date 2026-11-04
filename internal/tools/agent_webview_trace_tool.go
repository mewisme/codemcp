package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

const AgentWebViewTraceToolName = "agent_webview_trace"

type agentWebViewTraceProvider interface {
	ScreenshotLease(string) (browser.LeaseSnapshot, bool)
	TraceAgentWebView(context.Context, string, string, string) (chatgptweb.ManagedSurfaceTrace, error)
}

func RegisterAgentWebViewTraceTool(registry *Registry, runtime *Runtime) {
	registry.MustRegister(AgentWebViewTraceToolName, Schema{
		Name: AgentWebViewTraceToolName, Title: "Trace Managed Agent WebView",
		Description: "Inspect or test DOM structure on an existing owned ChatGPT Web managed-agent surface. Uses the same Desktop WebView2 userdata and leased tab; never opens another browser/window, navigates, types, clicks, or sends prompts. The test suites check composer, effort picker, connector mention, and plus-button state without changing the page. For visual captures, use screenshot with target=webview and the same agent_id. The standalone C# trace window is a fallback when no managed surface exists.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"action":{"type":"string","enum":["inspect","test"]},"suite":{"type":"string","enum":["composer","effort","connector","plus"]}},"required":["workspace_id","agent_id","action"],"additionalProperties":false}`),
		Annotations: ToolAnnotations(RiskRead),
		Capability:  toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		resolution, err := runtime.ResolveWorkspaceAccess(ctx, workspaceID)
		if err != nil {
			return ErrorResult(err), nil
		}
		controller, err := managedAgentMCPController(ctx, runtime, true)
		if err != nil {
			return ErrorResult(err), nil
		}
		id, err := requiredManagedAgentID(args)
		if err != nil {
			return ErrorResult(err), nil
		}
		action, err := requiredString(args, "action")
		if err != nil {
			return ErrorResult(err), nil
		}
		if action != "inspect" && action != "test" {
			return ErrorResult(fmt.Errorf("unsupported agent WebView trace action %q", action)), nil
		}
		suite, err := optionalString(args, "suite")
		if err != nil {
			return ErrorResult(err), nil
		}
		if action == "inspect" {
			if suite != "" {
				return ErrorResult(errors.New("suite is only supported for action=test")), nil
			}
			suite = "inspect"
		} else if suite != "composer" && suite != "effort" && suite != "connector" && suite != "plus" {
			return ErrorResult(errors.New("test suite must be composer, effort, connector or plus")), nil
		}
		agent, err := runtime.Agents.Get(ctx, controller, id)
		if err != nil {
			return ErrorResult(err), nil
		}
		if agent.WorkspaceID != resolution.WorkspaceID || agent.Backend != chatgptweb.AgentBackendID || agent.AttemptGeneration == 0 {
			return ErrorResult(errors.New("trace target is not an owned ChatGPT Web agent attempt in this workspace")), nil
		}
		provider, err := runtime.browserScreenshotProvider()
		if err != nil {
			return ErrorResult(err), nil
		}
		traceProvider, ok := provider.(agentWebViewTraceProvider)
		if !ok {
			return ErrorResult(errors.New("managed WebView trace is unavailable on this runtime")), nil
		}
		key := managedagent.AttemptResourceKey(agent.ID, agent.AttemptGeneration)
		lease, found := traceProvider.ScreenshotLease(key)
		if !found || lease.State != browser.LeaseActive || lease.TabID == "" ||
			(lease.AgentID != string(agent.ID) && lease.AgentID != key) {
			return ErrorResult(errors.New("active managed agent WebView lease is unavailable; standalone C# trace is a fallback only")), nil
		}
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		trace, err := traceProvider.TraceAgentWebView(probeCtx, key, lease.TabID, suite)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(struct {
			AgentID string                         `json:"agent_id"`
			TabID   string                         `json:"tab_id"`
			Action  string                         `json:"action"`
			Suite   string                         `json:"suite,omitempty"`
			Trace   chatgptweb.ManagedSurfaceTrace `json:"trace"`
		}{AgentID: string(id), TabID: lease.TabID, Action: action, Suite: suite, Trace: trace}), nil
	})
}
