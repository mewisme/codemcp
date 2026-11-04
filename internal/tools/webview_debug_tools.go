package tools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

const (
	WebViewDebugSessionToolName = "webview_debug_session"
	WebViewDebugQueryToolName   = "webview_debug_query"
	WebViewDebugActionToolName  = "webview_debug_action"
	WebViewDebugCaptureToolName = "webview_debug_capture"
)

type webviewDebugProvider interface {
	OpenWebViewDebug(context.Context, string, string) (chatgptweb.DebugSession, error)
	CloseWebViewDebug(context.Context, string, string, string) error
	RunWebViewDebug(context.Context, string, string, string, chatgptweb.DebugAction) (chatgptweb.DebugSession, chatgptweb.DebugActionResult, error)
}

type webviewDebugAgentQueryProvider interface {
	QueryAgentWebViewDebug(context.Context, string, string, chatgptweb.DebugAction) (chatgptweb.DebugActionResult, error)
}

type webviewDebugCaptureProvider interface {
	CaptureWebViewDebug(context.Context, string, string, string, string, bool) ([]byte, error)
}

func webviewDebugHost(runtime *Runtime) (webviewDebugProvider, error) {
	provider, err := runtime.browserScreenshotProvider()
	if err != nil {
		return nil, err
	}
	debug, ok := provider.(webviewDebugProvider)
	if !ok {
		return nil, errors.New("native Desktop WebView debug host is unavailable")
	}
	return debug, nil
}

func debugCallerSession(ctx context.Context) (string, error) {
	identity := strings.TrimSpace(RuntimeStateIdentity(ctx))
	if identity == "" {
		return "", errors.New("WebView debug requires a trusted MCP session or transport controller identity")
	}
	return identity, nil
}

func requireDebugApproval(ctx context.Context, runtime *Runtime, toolName, workspaceID string, args map[string]any, guard *screenshotApprovalUses) error {
	requestID := strings.TrimSpace(ApprovalRequestID(ctx))
	if runtime == nil || runtime.Approvals == nil || requestID == "" {
		return controlguard.New(controlguard.CodeExternalAccess, "Authenticated Desktop WebView debug control requires an explicit operator approval", true, nil)
	}
	approved, ok := runtime.Approvals.Get(requestID)
	if !ok || approved.Status != approval.StatusConsumed || approved.TargetTool != toolName || approved.WorkspaceID != workspaceID ||
		!screenshotApprovalSessionMatches(approved.SessionHash, MCPSessionID(ctx)) {
		return errors.New("WebView debug approval is unavailable, untrusted or belongs to another session")
	}
	var permitted map[string]any
	if err := json.Unmarshal(approved.Arguments, &permitted); err != nil {
		return err
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return err
	}
	var submitted map[string]any
	if err := json.Unmarshal(encoded, &submitted); err != nil {
		return err
	}
	if !reflect.DeepEqual(permitted, submitted) || !guard.claim(requestID) {
		return errors.New("WebView debug approval arguments mismatch or approval was already used")
	}
	return nil
}

func RegisterWebViewDebugTools(registry *Registry, runtime *Runtime) {
	var approvedSession, approvedActions screenshotApprovalUses
	registry.MustRegister(WebViewDebugSessionToolName, Schema{
		Name: WebViewDebugSessionToolName, Title: "Manage Desktop WebView Debug Session",
		Description: "Create or close a dedicated Temporary Chat WebView2 debugging surface independent of managed-agent leases. One live session, 10-minute idle TTL and 30-minute maximum lifetime. Open requires explicit approval and stays bound to the same workspace and trusted MCP session or transport controller identity. No JavaScript or arbitrary navigation is exposed.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"action":{"type":"string","enum":["open","close"]},"session_id":{"type":"string","pattern":"^debug_[0-9a-f]{16}$"}},"required":["workspace_id","action"],"additionalProperties":false}`),
		Approval:    inlineApprovalMetadata(), Annotations: ToolAnnotations(RiskEdit),
		Capability: toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		resolved, err := runtime.ResolveWorkspaceAccess(ctx, workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		owner, err := debugCallerSession(ctx)
		if err != nil {
			return ErrorResult(err), nil
		}
		action, err := requiredString(args, "action")
		if err != nil {
			return ErrorResult(err), nil
		}
		provider, err := webviewDebugHost(runtime)
		if err != nil {
			return ErrorResult(err), nil
		}
		switch action {
		case "open":
			if _, exists := args["session_id"]; exists {
				return ErrorResult(errors.New("session_id is not valid for open")), nil
			}
			if err := requireDebugApproval(ctx, runtime, WebViewDebugSessionToolName, resolved.WorkspaceID, args, &approvedSession); err != nil {
				return Result{}, err
			}
			openCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
			defer cancel()
			session, err := provider.OpenWebViewDebug(openCtx, resolved.WorkspaceID, owner)
			if err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(session), nil
		case "close":
			id, err := requiredString(args, "session_id")
			if err != nil {
				return ErrorResult(err), nil
			}
			if err := validateWebViewDebugID(id); err != nil {
				return ErrorResult(err), nil
			}
			if err := provider.CloseWebViewDebug(ctx, id, resolved.WorkspaceID, owner); err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(map[string]any{"session_id": id, "closed": true}), nil
		default:
			return ErrorResult(errors.New("debug session action must be open or close")), nil
		}
	})
	registerWebViewDebugCommand(registry, runtime, WebViewDebugQueryToolName, false, &approvedActions)
	registerWebViewDebugCommand(registry, runtime, WebViewDebugActionToolName, true, &approvedActions)
	registerWebViewDebugCapture(registry, runtime)
}

func registerWebViewDebugCapture(registry *Registry, runtime *Runtime) {
	var approved screenshotApprovalUses
	registry.MustRegister(WebViewDebugCaptureToolName, Schema{
		Name: WebViewDebugCaptureToolName, Title: "Capture Debug WebView Screenshot",
		Description: "Capture the approved dedicated Temporary Chat debug surface with native WebView2 screenshot callbacks. Returns bounded image data. Cannot target arbitrary windows or another caller's session.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"session_id":{"type":"string","pattern":"^debug_[0-9a-f]{16}$"},"selector":{"type":"string","maxLength":256},"full_page":{"type":"boolean"}},"required":["workspace_id","session_id"],"additionalProperties":false}`),
		Approval:    inlineApprovalMetadata(), Annotations: ToolAnnotations(RiskEdit),
		Capability: toolCapability(CapabilityDomainCapture),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		resolved, err := runtime.ResolveWorkspaceAccess(ctx, workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		owner, err := debugCallerSession(ctx)
		if err != nil {
			return ErrorResult(err), nil
		}
		id, err := requiredString(args, "session_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		if err := validateWebViewDebugID(id); err != nil {
			return ErrorResult(err), nil
		}
		selector, err := optionalString(args, "selector")
		if err != nil {
			return ErrorResult(err), nil
		}
		if selector != "" {
			if err := chatgptweb.ValidateDebugAction(chatgptweb.DebugAction{Kind: "inspect", Selector: selector}); err != nil {
				return ErrorResult(err), nil
			}
		}
		fullPage := false
		if value, exists := args["full_page"]; exists {
			var ok bool
			fullPage, ok = value.(bool)
			if !ok {
				return ErrorResult(errors.New("full_page must be boolean")), nil
			}
		}
		if selector != "" && fullPage {
			return ErrorResult(errors.New("full_page and selector cannot be combined")), nil
		}
		if err := requireDebugApproval(ctx, runtime, WebViewDebugCaptureToolName, resolved.WorkspaceID, args, &approved); err != nil {
			return Result{}, err
		}
		provider, err := webviewDebugHost(runtime)
		if err != nil {
			return ErrorResult(err), nil
		}
		capture, ok := provider.(webviewDebugCaptureProvider)
		if !ok {
			return ErrorResult(errors.New("native debug screenshot provider is unavailable")), nil
		}
		captureCtx, cancel := context.WithTimeout(ctx, 85*time.Second)
		defer cancel()
		data, err := capture.CaptureWebViewDebug(captureCtx, id, resolved.WorkspaceID, owner, selector, fullPage)
		if err != nil {
			return ErrorResult(err), nil
		}
		encoded, mime, err := screenshotEncodeWithLimits(data, "auto", 85, 0, 0)
		if err != nil {
			return ErrorResult(err), nil
		}
		return Result{Content: []Content{
			{Type: "text", Text: fmt.Sprintf("Approved WebView debug screenshot: mime=%s bytes=%d", mime, len(encoded))},
			{Type: "image", Raw: map[string]any{"type": "image", "mimeType": mime, "data": base64.StdEncoding.EncodeToString(encoded)}},
		}, ResultType: "complete"}, nil
	})
}

func validateWebViewDebugID(id string) error {
	if len(id) != len("debug_")+16 || !strings.HasPrefix(id, "debug_") {
		return errors.New("invalid debug session ID")
	}
	for _, ch := range id[len("debug_"):] {
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return errors.New("invalid debug session ID")
		}
	}
	return nil
}

func registerWebViewDebugCommand(registry *Registry, runtime *Runtime, name string, mutate bool, guard *screenshotApprovalUses) {
	annotation := ToolAnnotations(RiskRead)
	description := "Inspect visible ChatGPT UI DOM elements by dynamic CSS selector, poll for exactly one match, or inspect sanitized DOM mutation sequence on an owned WebView debug session. No page script is accepted."
	if mutate {
		annotation = ToolAnnotations(RiskEdit)
		description = "Operate an explicitly approved dedicated debug WebView with non-destructive menu click, focus, scroll, native allowlisted key or single-line composer text. No Send, raw JavaScript or arbitrary navigation. Requires per-call operator approval."
	}
	inputSchema := `{"type":"object","properties":{"workspace_id":{"type":"string"},"session_id":{"type":"string","pattern":"^debug_[0-9a-f]{16}$"},"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"action":{"type":"string","enum":["inspect","wait","events"]},"selector":{"type":"string","maxLength":256},"timeout_ms":{"type":"integer","minimum":0,"maximum":5000},"interval_ms":{"type":"integer","minimum":0,"maximum":1000},"expected_count":{"type":"integer","minimum":0,"maximum":80},"attribute":{"type":"string","enum":["aria-valuenow","aria-expanded","aria-checked","data-state","data-selected-reasoning-effort"]},"equals":{"type":"string","maxLength":100}},"required":["workspace_id","action"],"oneOf":[{"required":["session_id"]},{"required":["agent_id"]}],"additionalProperties":false}`
	if mutate {
		inputSchema = `{"type":"object","properties":{"workspace_id":{"type":"string"},"session_id":{"type":"string","pattern":"^debug_[0-9a-f]{16}$"},"action":{"type":"string","enum":["click","focus","scroll","key","text"]},"selector":{"type":"string","maxLength":256},"key":{"type":"string","maxLength":20},"text":{"type":"string","maxLength":512},"delta_y":{"type":"integer","minimum":-1200,"maximum":1200},"timeout_ms":{"type":"integer","minimum":0,"maximum":5000},"interval_ms":{"type":"integer","minimum":0,"maximum":1000}},"required":["workspace_id","session_id","action"],"additionalProperties":false}`
	}
	registry.MustRegister(name, Schema{
		Name: name, Title: "Dynamic Desktop WebView Debug", Description: description,
		InputSchema: json.RawMessage(inputSchema),
		Approval: func() *ApprovalMetadata {
			if mutate {
				return inlineApprovalMetadata()
			}
			return nil
		}(),
		Annotations: annotation, Capability: toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		resolved, err := runtime.ResolveWorkspaceAccess(ctx, workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		owner, err := debugCallerSession(ctx)
		if err != nil {
			return ErrorResult(err), nil
		}
		id, err := optionalString(args, "session_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		agentID, err := optionalString(args, "agent_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		if id == "" && agentID == "" || id != "" && agentID != "" || mutate && id == "" {
			return ErrorResult(errors.New("exactly one debug session_id or read-only agent_id is required")), nil
		}
		if id != "" {
			if err := validateWebViewDebugID(id); err != nil {
				return ErrorResult(err), nil
			}
		}
		kind, err := requiredString(args, "action")
		if err != nil {
			return ErrorResult(err), nil
		}
		if mutate && kind != "click" && kind != "focus" && kind != "scroll" && kind != "key" && kind != "text" ||
			!mutate && kind != "inspect" && kind != "wait" && kind != "events" {
			return ErrorResult(fmt.Errorf("debug action %q is not available in this tool", kind)), nil
		}
		selector, err := optionalString(args, "selector")
		if err != nil {
			return ErrorResult(err), nil
		}
		key, err := optionalString(args, "key")
		if err != nil {
			return ErrorResult(err), nil
		}
		value, err := optionalString(args, "text")
		if err != nil {
			return ErrorResult(err), nil
		}
		timeout, err := optionalInt(args, "timeout_ms", 0, 0, 5000)
		if err != nil {
			return ErrorResult(err), nil
		}
		interval, err := optionalInt(args, "interval_ms", 0, 0, 1000)
		if err != nil {
			return ErrorResult(err), nil
		}
		delta, err := optionalInt(args, "delta_y", 0, -1200, 1200)
		if err != nil {
			return ErrorResult(err), nil
		}
		command := chatgptweb.DebugAction{Kind: kind, Selector: selector, Key: key, Text: value, DeltaY: delta, TimeoutMS: timeout, IntervalMS: interval}
		if _, exists := args["expected_count"]; exists {
			expected, err := optionalInt(args, "expected_count", 1, 0, 80)
			if err != nil {
				return ErrorResult(err), nil
			}
			command.ExpectedCount = &expected
		}
		attribute, err := optionalString(args, "attribute")
		if err != nil {
			return ErrorResult(err), nil
		}
		command.Attribute = attribute
		equals, err := optionalString(args, "equals")
		if err != nil {
			return ErrorResult(err), nil
		}
		command.Equals = equals
		if err := chatgptweb.ValidateDebugAction(command); err != nil {
			return ErrorResult(err), nil
		}
		provider, err := webviewDebugHost(runtime)
		if err != nil {
			return ErrorResult(err), nil
		}
		if mutate {
			if err := requireDebugApproval(ctx, runtime, name, resolved.WorkspaceID, args, guard); err != nil {
				return Result{}, err
			}
		}
		probeCtx, cancel := context.WithTimeout(ctx, 7*time.Second)
		defer cancel()
		if agentID != "" {
			controller, err := managedAgentMCPController(ctx, runtime, true)
			if err != nil {
				return ErrorResult(err), nil
			}
			agent, err := runtime.Agents.Get(ctx, controller, managedagent.ID(agentID))
			if err != nil {
				return ErrorResult(err), nil
			}
			if agent.WorkspaceID != resolved.WorkspaceID || agent.Backend != chatgptweb.AgentBackendID || agent.AttemptGeneration == 0 {
				return ErrorResult(errors.New("debug query target is not an owned ChatGPT Web agent")), nil
			}
			leaseProvider, err := runtime.browserScreenshotProvider()
			if err != nil {
				return ErrorResult(err), nil
			}
			key := managedagent.AttemptResourceKey(agent.ID, agent.AttemptGeneration)
			lease, exists := leaseProvider.ScreenshotLease(key)
			if !exists || lease.State != browser.LeaseActive || lease.TabID == "" ||
				(lease.AgentID != agentID && lease.AgentID != key) {
				return ErrorResult(errors.New("active managed agent WebView lease is unavailable")), nil
			}
			reader, ok := leaseProvider.(webviewDebugAgentQueryProvider)
			if !ok {
				return ErrorResult(errors.New("managed agent read-only debug attach is unavailable")), nil
			}
			result, err := reader.QueryAgentWebViewDebug(probeCtx, key, lease.TabID, command)
			if err != nil {
				return ErrorResult(err), nil
			}
			return JSONResult(struct {
				AgentID string                       `json:"agent_id"`
				Result  chatgptweb.DebugActionResult `json:"result"`
			}{AgentID: agentID, Result: result}), nil
		}
		session, result, err := provider.RunWebViewDebug(probeCtx, id, resolved.WorkspaceID, owner, command)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(struct {
			Session chatgptweb.DebugSession      `json:"session"`
			Result  chatgptweb.DebugActionResult `json:"result"`
		}{session, result}), nil
	})
}
