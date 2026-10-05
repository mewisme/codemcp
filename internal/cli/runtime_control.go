package cli

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/logger"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

type runtimeControlState = runtimecontrol.State

type runtimeReloadResult = runtimecontrol.ReloadResult
type runtimeStatusResult = runtimecontrol.RuntimeStatus
type workspaceReloadResult = runtimecontrol.WorkspaceReloadResult
type upstreamReloadResult = runtimecontrol.UpstreamReloadResult

type runtimeControlOptions = controlserver.Options
type runtimeControl = controlserver.Server

func reloadResult(cfg config.Config, networkRestarted bool) runtimeReloadResult {
	return runtimeReloadResult{
		PID:              os.Getpid(),
		NetworkRestarted: networkRestarted,
		ServerEnabled:    cfg.HTTP.MCP.Enabled,
		ServerPort:       cfg.HTTP.MCP.Port,
		AdminEnabled:     cfg.HTTP.Admin.Enabled,
		AdminPort:        cfg.HTTP.Admin.Port,
		Exposure:         cfg.HTTP.Exposure.Mode,
	}
}

func startRuntimeControl(options runtimeControlOptions) (*runtimeControl, error) {
	return controlserver.Start(options)
}

func startRuntimeControlContext(ctx context.Context, options runtimeControlOptions) (*runtimeControl, error) {
	return controlserver.StartContext(ctx, options)
}

func serveRuntimeControl(server *http.Server, listener net.Listener, log *logger.Logger) {
	controlserver.Serve(server, listener, log)
}

func runtimeControlRequest(ctx context.Context, method, path string, output any) (runtimeControlState, error) {
	return runtimecontrol.Request(ctx, method, path, nil, output)
}

func runtimeControlJSONRequest(ctx context.Context, method, path string, input, output any) (runtimeControlState, error) {
	return runtimecontrol.Request(ctx, method, path, input, output)
}

func prepareRuntimeChatGPTWebLogin(ctx context.Context) error {
	var result struct {
		Prepared bool `json:"prepared"`
	}
	_, err := runtimeControlRequest(ctx, http.MethodPost, "/integrations/chatgpt-web/login/prepare", &result)
	if err != nil {
		if runtimecontrol.IsUnavailable(err) {
			return nil
		}
		return err
	}
	if !result.Prepared {
		return errors.New("running CodeMCP runtime did not release the ChatGPT Web browser profile for login")
	}
	return nil
}

func requestRuntimeCLIApproval(ctx context.Context, capability string, args []string) error {
	var result struct {
		RequestID string `json:"request_id"`
	}
	_, err := runtimeControlJSONRequest(ctx, http.MethodPost, "/requests/consume-cli", map[string]any{"capability": capability, "args": args}, &result)
	if err != nil {
		return err
	}
	if strings.TrimSpace(result.RequestID) == "" {
		return errors.New("runtime control approval response is missing request id")
	}
	return nil
}

func requestRuntimeApprovalList(ctx context.Context) ([]approval.Request, error) {
	return application.ListApprovalRequests(ctx)
}

func requestRuntimeApprovalView(ctx context.Context, id string) (approval.Request, error) {
	return application.GetApprovalRequest(ctx, id)
}

func requestRuntimeApprovalResolve(ctx context.Context, action, id, reason string) (approval.Request, error) {
	switch action {
	case "approve":
		return application.ResolveApprovalRequest(ctx, id, true, reason)
	case "deny":
		return application.ResolveApprovalRequest(ctx, id, false, reason)
	default:
		return approval.Request{}, fmt.Errorf("unsupported approval action: %s", action)
	}
}

func requestRuntimeApprovalApprove(ctx context.Context, id, reason string) (approval.Request, error) {
	return requestRuntimeApprovalResolve(ctx, "approve", id, reason)
}

func requestRuntimeApprovalDeny(ctx context.Context, id, reason string) (approval.Request, error) {
	return requestRuntimeApprovalResolve(ctx, "deny", id, reason)
}

func requestRuntimeReload(ctx context.Context) (runtimeReloadResult, error) {
	var result runtimeReloadResult
	control, err := runtimeControlRequest(ctx, http.MethodPost, "/reload", &result)
	if err != nil {
		return runtimeReloadResult{}, err
	}
	if err := runtimecontrol.ValidatePID(ctx, control.PID, result.PID, "reload"); err != nil {
		return runtimeReloadResult{}, err
	}
	return result, nil
}

func requestRuntimeStatus(ctx context.Context) (runtimeStatusResult, error) {
	var result runtimeStatusResult
	control, err := runtimeControlRequest(ctx, http.MethodGet, "/status", &result)
	if err != nil {
		return runtimeStatusResult{}, err
	}
	if err := runtimecontrol.ValidatePID(ctx, control.PID, result.PID, "status"); err != nil {
		return runtimeStatusResult{}, err
	}
	return result, nil
}

func requestRuntimeShutdown(ctx context.Context) error {
	_, err := runtimeControlRequest(ctx, http.MethodPost, "/shutdown", &map[string]bool{})
	return err
}
