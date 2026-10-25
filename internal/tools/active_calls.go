package tools

import (
	"context"
	"errors"
	"strings"
	"sync"
)

var ErrToolCallNotActive = errors.New("tool call is not active in this workspace")

type ToolCallCancelResult struct {
	CallID   string `json:"call_id"`
	State    string `json:"state"`
	Accepted bool   `json:"accepted"`
}

type activeToolCall struct {
	workspaceID string
	ctx         context.Context
	cancel      context.CancelFunc
	requested   bool
}

type activeToolCallRegistry struct {
	mu    sync.Mutex
	calls map[string]*activeToolCall
}

func (r *Runtime) registerActiveToolCall(callID, workspaceID string, ctx context.Context, cancel context.CancelFunc) {
	if r == nil || callID == "" || workspaceID == "" || cancel == nil {
		return
	}
	r.activeToolCalls.mu.Lock()
	defer r.activeToolCalls.mu.Unlock()
	if r.activeToolCalls.calls == nil {
		r.activeToolCalls.calls = make(map[string]*activeToolCall)
	}
	r.activeToolCalls.calls[callID] = &activeToolCall{workspaceID: workspaceID, ctx: ctx, cancel: cancel}
}

func (r *Runtime) unregisterActiveToolCall(callID string) {
	if r == nil {
		return
	}
	r.activeToolCalls.mu.Lock()
	delete(r.activeToolCalls.calls, callID)
	r.activeToolCalls.mu.Unlock()
}

func (r *Runtime) toolCallCancelRequested(callID string) bool {
	if r == nil {
		return false
	}
	r.activeToolCalls.mu.Lock()
	defer r.activeToolCalls.mu.Unlock()
	call := r.activeToolCalls.calls[callID]
	return call != nil && call.requested
}

func (r *Runtime) ToolCallCancellationState(workspaceID, callID string) string {
	if r == nil || strings.TrimSpace(workspaceID) == "" || strings.TrimSpace(callID) == "" {
		return ""
	}
	r.activeToolCalls.mu.Lock()
	defer r.activeToolCalls.mu.Unlock()
	call := r.activeToolCalls.calls[callID]
	if call == nil || call.workspaceID != workspaceID || call.ctx.Err() != nil && !call.requested {
		return ""
	}
	if call.requested {
		return "cancelling"
	}
	return "running"
}

func (r *Runtime) ActiveToolCall(workspaceID, callID string) bool {
	return r.ToolCallCancellationState(workspaceID, callID) == "running"
}

func (r *Runtime) CancelToolCall(workspaceID, callID string) (ToolCallCancelResult, error) {
	if r == nil || strings.TrimSpace(workspaceID) == "" || strings.TrimSpace(callID) == "" {
		return ToolCallCancelResult{}, ErrToolCallNotActive
	}
	r.activeToolCalls.mu.Lock()
	call := r.activeToolCalls.calls[callID]
	if call == nil || call.workspaceID != workspaceID || call.ctx.Err() != nil && !call.requested {
		r.activeToolCalls.mu.Unlock()
		return ToolCallCancelResult{}, ErrToolCallNotActive
	}
	if call.requested {
		r.activeToolCalls.mu.Unlock()
		return ToolCallCancelResult{CallID: callID, State: "cancelling", Accepted: true}, nil
	}
	call.requested = true
	call.cancel()
	r.activeToolCalls.mu.Unlock()
	return ToolCallCancelResult{CallID: callID, State: "cancelling", Accepted: true}, nil
}