package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func TestHTTPClosedPlanSessionCanBeRecoveredWithoutRuntimeRestart(t *testing.T) {
	for _, closeMode := range []string{"delete", "shutdown-loopback", "shutdown-cloudflare", "shutdown-inflight", "shutdown-from-tool"} {
		t.Run(closeMode, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			state := t.TempDir()
			manager := plandoc.NewExecutionManager()
			binding := plandoc.ExecutionBinding{
				WorkspaceID: "ws_test", WorktreeID: plandoc.MainWorktreeID,
				PlanName: "session-recovery", SchemaVersion: plandoc.V2SchemaVersion,
				BaselineContentID: "sha256:" + strings.Repeat("a", 64),
				Phase:             plandoc.Phase{ID: "1", Title: "Pending work"},
			}
			registry := tools.NewRegistry()
			var runtime *HTTPRuntime
			await := func(done <-chan struct{}) {
				t.Helper()
				select {
				case <-done:
				case <-time.After(5 * time.Second):
					t.Fatal("HTTP shutdown did not cancel and drain the active tool")
				}
			}
			registry.MustRegister("close_transport", tools.Schema{
				Name: "close_transport", Annotations: tools.ToolAnnotations(tools.RiskRead),
				InputSchema: json.RawMessage(`{"type":"object"}`),
			}, func(context.Context, map[string]any) (tools.Result, error) {
				runtime.CloseSubscriptions()
				return tools.TextResult("closing"), nil
			})
			started, cancelled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
			releaseMutation := sync.OnceFunc(func() { close(release) })
			defer releaseMutation()
			registry.MustRegister("wait_for_shutdown", tools.Schema{
				Name: "wait_for_shutdown", Annotations: tools.ToolAnnotations(tools.RiskRead),
				InputSchema: json.RawMessage(`{"type":"object"}`),
			}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
				finish, err := manager.BeginMutation(tools.RuntimeStateKey(ctx), "ws_test", plandoc.MainWorktreeID)
				if err != nil {
					return tools.ErrorResult(err), nil
				}
				defer finish()
				close(started)
				select {
				case <-ctx.Done():
					close(cancelled)
				case <-release:
					return tools.TextResult("drained"), nil
				}
				<-release
				return tools.Result{}, ctx.Err()
			})
			registry.MustRegister("project_context", tools.Schema{
				Name: "project_context", Annotations: tools.ToolAnnotations(tools.RiskRead),
				InputSchema: json.RawMessage(`{"type":"object","properties":{"plan_execution":{"type":"boolean"}}}`),
			}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
				_, err := manager.BindScoped(tools.RuntimeStateKey(ctx), binding, state)
				if err != nil {
					return tools.ErrorResult(err), nil
				}
				return tools.TextResult("bound"), nil
			})
			toolRuntime := &tools.Runtime{Registry: registry, PlanExecutions: manager}
			runtime = NewHTTPRuntimeWithTools(toolRuntime)
			t.Cleanup(runtime.CloseSubscriptions)
			handler, err := runtime.CompatibleHandler(closeMode == "shutdown-cloudflare")
			if err != nil {
				t.Fatal(err)
			}
			call := func(method, session, body string) *httptest.ResponseRecorder {
				t.Helper()
				req := httptest.NewRequest(method, "/mcp", strings.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Accept", "application/json, text/event-stream")
				req.Header.Set(ProtocolVersionHeader, "2025-06-18")
				if session != "" {
					req.Header.Set(SessionIDHeader, session)
				}
				res := httptest.NewRecorder()
				handler.ServeHTTP(res, req)
				return res
			}
			open := func() string {
				t.Helper()
				res := call(http.MethodPost, "", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`)
				if res.Code != http.StatusOK || res.Header().Get(SessionIDHeader) == "" {
					t.Fatalf("initialize: %d %s", res.Code, res.Body.String())
				}
				session := res.Header().Get(SessionIDHeader)
				initialized := call(http.MethodPost, session, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
				if initialized.Code != http.StatusAccepted {
					t.Fatalf("initialized: %d %s", initialized.Code, initialized.Body.String())
				}
				return session
			}
			owner := open()
			bind := call(http.MethodPost, owner, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"project_context","arguments":{"plan_execution":true}}}`)
			if bind.Code != http.StatusOK || !strings.Contains(bind.Body.String(), "bound") {
				t.Fatalf("bind: %d %s", bind.Code, bind.Body.String())
			}
			if len(manager.WorktreeBindings("ws_test", plandoc.MainWorktreeID)) != 1 {
				t.Fatal("finishing a request incorrectly retired a still-open session")
			}
			if err := manager.RecoverUncertainLease(state, "ws_test", plandoc.MainWorktreeID, func() error { return nil }); !errors.Is(err, plandoc.ErrExecutionBindingConflict) {
				t.Fatalf("live session was recovered: %v", err)
			}
			if closeMode == "delete" {
				closed := call(http.MethodDelete, owner, "")
				if closed.Code != http.StatusNoContent {
					t.Fatalf("delete session: %d %s", closed.Code, closed.Body.String())
				}
			} else {
				if closeMode == "shutdown-inflight" {
					requestDone, shutdownDone := make(chan struct{}), make(chan struct{})
					go func() {
						call(http.MethodPost, owner, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wait_for_shutdown","arguments":{}}}`)
						close(requestDone)
					}()
					await(started)
					go func() {
						runtime.CloseSubscriptions()
						close(shutdownDone)
					}()
					await(cancelled)
					if err := plandoc.NewExecutionManager().RecoverUncertainLease(state, "ws_test", plandoc.MainWorktreeID, func() error { return nil }); !errors.Is(err, plandoc.ErrExecutionBindingConflict) {
						t.Fatalf("HTTP shutdown released lock before tool drained: %v", err)
					}
					releaseMutation()
					await(requestDone)
					await(shutdownDone)
				}
				if closeMode == "shutdown-from-tool" {
					done := make(chan struct{})
					go func() {
						call(http.MethodPost, owner, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"close_transport","arguments":{}}}`)
						close(done)
					}()
					await(done)
				}
				runtime.CloseSubscriptions()
				for _, ingress := range []*sdkHTTPIngress{&runtime.localSDK, &runtime.cloudflareSDK} {
					await(ingress.closedDone)
					if ingress.server != nil {
						for range ingress.server.Server.Sessions() {
							t.Fatal("HTTP shutdown retained SDK session")
						}
					}
				}
				if len(manager.WorktreeBindings("ws_test", plandoc.MainWorktreeID)) != 0 {
					t.Fatal("HTTP shutdown returned before plan retirement")
				}
				if closed := call(http.MethodDelete, owner, ""); closed.Code != http.StatusServiceUnavailable {
					t.Fatalf("closed ingress admitted request: %d", closed.Code)
				}
				runtime = NewHTTPRuntimeWithTools(toolRuntime)
				t.Cleanup(runtime.CloseSubscriptions)
				handler, err = runtime.CompatibleHandler(closeMode == "shutdown-cloudflare")
				if err != nil {
					t.Fatal(err)
				}
			}
			deadline := time.NewTimer(5 * time.Second)
			defer deadline.Stop()
			tick := time.NewTicker(time.Millisecond)
			defer tick.Stop()
			for len(manager.WorktreeBindings("ws_test", plandoc.MainWorktreeID)) != 0 {
				select {
				case <-tick.C:
				case <-deadline.C:
					t.Fatal("transport close did not retire the plan session")
				}
			}
			marker := filepath.Join(state, "plan-execution-leases", "main.lease")
			if _, err := os.Stat(marker); err != nil {
				t.Fatalf("transport close erased incomplete lease: %v", err)
			}
			stale := call(http.MethodPost, owner, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"project_context","arguments":{"plan_execution":true}}}`)
			if stale.Code != http.StatusNotFound {
				t.Fatalf("closed transport still admitted calls: %d %s", stale.Code, stale.Body.String())
			}
			replacement := open()
			defer call(http.MethodDelete, replacement, "")
			denied := call(http.MethodPost, replacement, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"project_context","arguments":{"plan_execution":true}}}`)
			if !strings.Contains(denied.Body.String(), "recovery") {
				t.Fatalf("new session bypassed durable recovery: %s", denied.Body.String())
			}
			if err := manager.RecoverUncertainLease(state, "ws_test", plandoc.MainWorktreeID, func() error { return nil }); err != nil {
				t.Fatalf("approved recovery in original runtime: %v", err)
			}
			admitted := call(http.MethodPost, replacement, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"project_context","arguments":{"plan_execution":true}}}`)
			if !strings.Contains(admitted.Body.String(), "bound") {
				t.Fatalf("new session failed after recovery: %s", admitted.Body.String())
			}
		})
	}
}
