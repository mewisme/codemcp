package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/doctor"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopPromptListAndRenderedGetWirePayload(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store := instructioncontext.NewPromptStore(item.Path)
	_, err = store.Save(instructioncontext.PromptScopeWorkspace, instructioncontext.PromptDefinition{
		Version: 1, Name: "commit", Messages: []instructioncontext.PromptMessage{
			{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Commit related files"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		Prompts: &application.PromptService{Workspaces: manager},
	}); err != nil {
		t.Fatal(err)
	}
	invoke := func(op capability.ID, input any) (any, error) {
		encoded, err := json.Marshal(input)
		if err != nil {
			return nil, err
		}
		payload, err := json.Marshal(InvokePayload{Input: encoded})
		if err != nil {
			return nil, err
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(op), payload)
	}
	items, err := invoke(capability.PromptList, map[string]string{"workspace_id": item.ID})
	if err != nil {
		t.Fatalf("Desktop prompt.list: %v", err)
	}
	list, ok := items.([]instructioncontext.ScopedPrompt)
	if !ok || len(list) != 1 || list[0].Definition.Name != "commit" {
		t.Fatalf("Desktop Prompt inventory: %#v", items)
	}
	rendered, err := invoke(capability.PromptGet, map[string]any{
		"workspace_id": item.ID, "name": "commit", "arguments": map[string]string{},
	})
	if err != nil {
		t.Fatalf("Desktop prompt.get: %v", err)
	}
	value, ok := rendered.(map[string]any)
	if !ok {
		t.Fatalf("Desktop render result: %#v", rendered)
	}
	messages, ok := value["messages"].([]instructioncontext.PromptMessage)
	if !ok || len(messages) != 1 || messages[0].Content.Text != "Commit related files" {
		t.Fatalf("Desktop rendered Prompt: %#v", rendered)
	}
}

func TestDesktopPromptMutationCanonicalDispatchAndScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	authorized := false
	dispatcher := application.NewDispatcher()
	service := &application.PromptService{Workspaces: manager, AllowGlobalMutation: func(ctx context.Context) bool {
		if application.OperationInterfaceFromContext(ctx) != application.OperationInterfaceDesktop {
			t.Error("global authorization did not receive Desktop interface")
		}
		return authorized
	}}
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{Prompts: service}); err != nil {
		t.Fatal(err)
	}
	invoke := func(op capability.ID, input any, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(op), mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}))
	}
	definition := instructioncontext.PromptDefinition{Version: 1, Name: "desktop-review", Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Original"}}}}
	global := application.PromptWriteRequest{Scope: instructioncontext.PromptScopeGlobal, Definition: definition}
	local := application.PromptWriteRequest{Scope: instructioncontext.PromptScopeWorkspace, WorkspaceID: item.ID, Definition: definition}
	for _, op := range []capability.ID{capability.PromptCreate, capability.PromptUpdate, capability.PromptDelete} {
		spec, ok := capability.Lookup(op)
		if !ok || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || !dispatcher.Bound(op) {
			t.Fatalf("%s lacks canonical operator binding", op)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt {
			t.Fatalf("%s unavailable to native Desktop", op)
		}
	}
	if _, err := invoke(capability.PromptCreate, global, false); err == nil {
		t.Fatal("unauthorized global create succeeded")
	}
	if _, err := invoke(capability.PromptCreate, local, false); err != nil {
		t.Fatalf("workspace create: %v", err)
	}
	if _, err := invoke(capability.PromptUpdate, global, false); err == nil {
		t.Fatal("unauthorized global update succeeded")
	}
	local.Definition.Messages[0].Content.Text = "Updated"
	if _, err := invoke(capability.PromptUpdate, local, false); err != nil {
		t.Fatalf("workspace update: %v", err)
	}
	got, err := service.Definition(item.ID, definition.Name)
	if err != nil || got.Scope != instructioncontext.PromptScopeWorkspace || got.Definition.Messages[0].Content.Text != "Updated" {
		t.Fatalf("workspace persistence: %#v %v", got, err)
	}
	remove := application.PromptDeleteRequest{Scope: instructioncontext.PromptScopeWorkspace, WorkspaceID: item.ID, Name: definition.Name}
	if _, err := invoke(capability.PromptDelete, remove, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed delete: %v", err)
	}
	if _, err := service.Definition(item.ID, definition.Name); err != nil {
		t.Fatalf("unconfirmed delete changed state: %v", err)
	}
	if _, err := invoke(capability.PromptDelete, remove, true); err != nil {
		t.Fatalf("confirmed delete: %v", err)
	}
	if _, err := service.Definition(item.ID, definition.Name); err == nil {
		t.Fatal("workspace delete retained prompt")
	}
	globalRemove := application.PromptDeleteRequest{Scope: instructioncontext.PromptScopeGlobal, Name: definition.Name}
	if _, err := invoke(capability.PromptDelete, globalRemove, true); err == nil {
		t.Fatal("unauthorized global delete succeeded")
	}
	authorized = true
	if _, err := invoke(capability.PromptCreate, global, false); err != nil {
		t.Fatalf("global create: %v", err)
	}
	global.Definition.Messages[0].Content.Text = "Global updated"
	if _, err := invoke(capability.PromptUpdate, global, false); err != nil {
		t.Fatalf("global update: %v", err)
	}
	got, err = service.Definition("", definition.Name)
	if err != nil || got.Scope != instructioncontext.PromptScopeGlobal || got.Definition.Messages[0].Content.Text != "Global updated" {
		t.Fatalf("global persistence: %#v %v", got, err)
	}
	if _, err := invoke(capability.PromptDelete, globalRemove, true); err != nil {
		t.Fatalf("global delete: %v", err)
	}
	if _, err := service.Definition("", definition.Name); err == nil {
		t.Fatal("global delete retained prompt")
	}
}

func TestDesktopPromptMutationMalformedDenialAndNativeOwner(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{Prompts: &application.PromptService{Workspaces: manager, AllowGlobalMutation: func(context.Context) bool { return true }}}); err != nil {
		t.Fatal(err)
	}
	definition := instructioncontext.PromptDefinition{Version: 1, Name: "denied", Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Safe"}}}}
	for _, tc := range []struct {
		name      string
		operation capability.ID
		wire      []byte
	}{
		{"malformed envelope", capability.PromptCreate, []byte(`{"input":{}} trailing`)},
		{"spoofed interface", capability.PromptUpdate, []byte(`{"input":{},"interface":"mcp"}`)},
		{"malformed body", capability.PromptCreate, mustJSON(t, InvokePayload{Input: json.RawMessage(`{"scope":42}`)})},
		{"unknown body field", capability.PromptUpdate, mustJSON(t, InvokePayload{Input: json.RawMessage(`{"scope":"workspace","unexpected":true}`)})},
		{"unconfirmed destructive", capability.PromptDelete, mustJSON(t, InvokePayload{Input: mustJSON(t, application.PromptDeleteRequest{Scope: "workspace", WorkspaceID: item.ID, Name: definition.Name})})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(tc.operation), tc.wire); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
				t.Fatalf("expected invalid argument, got %v", err)
			}
		})
	}
	for _, tc := range []struct {
		name      string
		operation capability.ID
		input     any
	}{
		{"missing workspace", capability.PromptCreate, application.PromptWriteRequest{Scope: "workspace", Definition: definition}},
		{"unknown workspace", capability.PromptUpdate, application.PromptWriteRequest{Scope: "workspace", WorkspaceID: "ws_missing", Definition: definition}},
		{"invalid scope", capability.PromptCreate, application.PromptWriteRequest{Scope: "invalid", Definition: definition}},
		{"global workspace spoof", capability.PromptCreate, application.PromptWriteRequest{Scope: "global", WorkspaceID: item.ID, Definition: definition}},
		{"global delete spoof", capability.PromptDelete, application.PromptDeleteRequest{Scope: "global", WorkspaceID: item.ID, Name: definition.Name}},
		{"missing delete workspace", capability.PromptDelete, application.PromptDeleteRequest{Scope: "workspace", Name: definition.Name}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(tc.operation), mustJSON(t, InvokePayload{Input: mustJSON(t, tc.input), Confirmed: true})); err == nil {
				t.Fatal("invalid target accepted")
			}
		})
	}
	unbound := &fakeOperationDispatcher{bound: map[capability.ID]bool{}}
	for _, op := range []capability.ID{capability.PromptCreate, capability.PromptUpdate, capability.PromptDelete} {
		if _, err := dispatchDesktopOperation(t.Context(), unbound, string(op), mustJSON(t, InvokePayload{Input: mustJSON(t, application.PromptWriteRequest{Scope: "workspace", WorkspaceID: item.ID, Definition: definition}), Confirmed: true})); application.ErrorCodeOf(err) != application.ErrorUnsupported {
			t.Fatalf("unbound %s: %v", op, err)
		}
	}
	if unbound.callCount() != 0 {
		t.Fatal("unbound operation reached Go owner")
	}
}

func TestDesktopSkillOperatorInventoryAndMutationConfirmation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		Skills: application.NewSkillManagementService(manager),
	}); err != nil {
		t.Fatal(err)
	}
	send := func(id capability.ID, input any, confirmed bool) (any, error) {
		raw, err := json.Marshal(input)
		if err != nil {
			return nil, err
		}
		payload, err := json.Marshal(InvokePayload{Input: raw, Confirmed: confirmed})
		if err != nil {
			return nil, err
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), payload)
	}
	inventory, err := send(capability.SkillInventoryList, application.SkillListRequest{
		Scope: application.SkillScopeRequest{WorkspaceID: item.ID},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := inventory.(application.SkillListResult); !ok {
		t.Fatalf("skill inventory result %T", inventory)
	}
	remove := application.SkillRemoveRequest{Scope: application.SkillScopeRequest{WorkspaceID: item.ID}, Name: "missing"}
	if _, err := send(capability.SkillRemove, remove, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed destructive Skill remove accepted: %v", err)
	}
	if _, err := send(capability.SkillRemove, remove, true); err == nil {
		t.Fatal("confirmed remove of nonexistent Skill returned success")
	}
	if _, err := send(capability.SkillInstall, application.SkillAddRequest{
		Scope: application.SkillScopeRequest{WorkspaceID: item.ID}, Source: "not-a-github-source",
	}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed install accepted: %v", err)
	}
}

func TestDesktopActivityViewReturnsCanonicalRequestAndResponse(t *testing.T) {
	stream := activity.NewStream()
	stream.Publish(activity.Event{
		CallID: "call_desktop", Kind: string(activity.EventToolCall), Phase: "start", Tool: "project_context", Status: "running", WorkspaceID: "ws_desktop",
		Raw: map[string]any{"arguments": map[string]any{"workspace_id": "ws_desktop", "token": "SECRET_REQUEST"}},
	})
	stream.Publish(activity.Event{
		CallID: "call_desktop", Kind: string(activity.EventToolCall), Phase: "finish", Tool: "project_context", Status: "ok", WorkspaceID: "ws_desktop",
		Raw: map[string]any{"result": map[string]any{"output": "canonical response", "api_key": "SECRET_RESPONSE"}},
	})
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Activity: stream}); err != nil {
		t.Fatal(err)
	}
	input := json.RawMessage(`{"call_id":"call_desktop","workspace_id":"ws_desktop"}`)
	payload, err := json.Marshal(InvokePayload{Input: input})
	if err != nil {
		t.Fatal(err)
	}
	value, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ActivityView), payload)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Request  map[string]any `json:"request"`
		Response map[string]any `json:"response"`
	}
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	arguments, ok := got.Request["arguments"].(map[string]any)
	if !ok || arguments["workspace_id"] != "ws_desktop" || arguments["token"] != "<redacted>" {
		t.Fatalf("desktop request arguments invalid: %#v", got.Request)
	}
	if got.Response["output"] != "canonical response" || got.Response["api_key"] != "<redacted>" {
		t.Fatalf("desktop response invalid: %#v", got.Response)
	}
}

type fakeOperationDispatcher struct {
	mu      sync.Mutex
	bound   map[capability.ID]bool
	calls   []application.DispatchRequest
	ifaces  []application.OperationInterface
	err     error
	block   bool
	started chan struct{}
}

func TestDesktopOAuthCallbackUsesAuthenticatedOperatorOperationNotProtocolRoute(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.UpstreamAuthComplete: true, capability.ID("oauth.callback.complete"): true,
	}}
	input, err := json.Marshal(map[string]string{
		"id": "alpha", "session_id": "session-alpha", "callback_url": "https://callback.example/path?code=PRIVATE_CODE",
	})
	if err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal(InvokePayload{Input: input})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, "oauth.callback.complete", wire); application.ErrorCodeOf(err) != application.ErrorUnsupported {
		t.Fatalf("protocol callback bypassed operator authorization: %v", err)
	}
	if dispatcher.callCount() != 0 {
		t.Fatal("rejected protocol callback reached Go dispatcher")
	}
	result, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.UpstreamAuthComplete), wire)
	if err != nil {
		t.Fatal(err)
	}
	value, ok := result.(map[string]any)
	if !ok || value["operation"] != string(capability.UpstreamAuthComplete) {
		t.Fatalf("unexpected completion dispatch result: %#v", result)
	}
	if dispatcher.callCount() != 1 || dispatcher.ifaces[0] != application.OperationInterfaceDesktop || dispatcher.calls[0].Operation != capability.UpstreamAuthComplete {
		t.Fatal("operator action did not use authenticated Desktop operation transport")
	}
}

func (dispatcher *fakeOperationDispatcher) Bound(id capability.ID) bool {
	dispatcher.mu.Lock()
	defer dispatcher.mu.Unlock()
	return dispatcher.bound[id]
}

func (dispatcher *fakeOperationDispatcher) Dispatch(ctx context.Context, request application.DispatchRequest) (application.DispatchResult, error) {
	dispatcher.mu.Lock()
	dispatcher.calls = append(dispatcher.calls, request)
	dispatcher.ifaces = append(dispatcher.ifaces, application.OperationInterfaceFromContext(ctx))
	err := dispatcher.err
	block := dispatcher.block
	started := dispatcher.started
	dispatcher.mu.Unlock()
	if started != nil {
		select {
		case <-started:
		default:
			close(started)
		}
	}
	if block {
		<-ctx.Done()
		return application.DispatchResult{}, ctx.Err()
	}
	if err != nil {
		return application.DispatchResult{}, err
	}
	spec, _ := capability.Lookup(request.Operation)
	semantics, _ := application.OperationSemanticsFor(request.Operation)
	return application.DispatchResult{
		Operation: request.Operation,
		Metadata:  spec,
		Semantics: semantics,
		Value:     map[string]any{"operation": string(request.Operation)},
	}, nil
}

func (dispatcher *fakeOperationDispatcher) callCount() int {
	dispatcher.mu.Lock()
	defer dispatcher.mu.Unlock()
	return len(dispatcher.calls)
}

func TestOperationCatalogCoversDesktopHumanCapabilityContract(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{}}
	for _, spec := range capability.All() {
		dispatcher.bound[spec.ID] = true
	}
	catalog := BuildOperationCatalog(dispatcher)
	if catalog.Version != 1 || catalog.CapabilityInventoryVersion != capability.InventoryVersion || catalog.Surface != capability.SurfaceDesktop {
		t.Fatalf("catalog header=%#v", catalog)
	}
	if len(catalog.Lifecycle) == 0 || len(catalog.Navigation) == 0 || catalog.TimestampFormat == "" {
		t.Fatalf("canonical presentation vocabulary missing: %#v", catalog)
	}

	want := map[capability.ID]capability.Spec{}
	for _, spec := range capability.All() {
		if spec.Audience != capability.AudienceOperator && spec.Audience != capability.AudienceReviewer {
			continue
		}
		if _, ok := spec.Surface(capability.SurfaceDesktop); ok {
			want[spec.ID] = spec
		}
	}
	if len(catalog.Operations) != len(want) {
		t.Fatalf("catalog operations=%d want=%d", len(catalog.Operations), len(want))
	}
	seen := map[capability.ID]bool{}
	for _, operation := range catalog.Operations {
		spec, ok := want[operation.ID]
		if !ok {
			t.Fatalf("unexpected Desktop operation %s", operation.ID)
		}
		if seen[operation.ID] {
			t.Fatalf("duplicate Desktop operation %s", operation.ID)
		}
		seen[operation.ID] = true
		contract, _ := spec.Surface(capability.SurfaceDesktop)
		if operation.Kind != spec.Kind || operation.Audience != spec.Audience ||
			operation.Authorization != spec.Authorization || operation.Risk != spec.Risk ||
			operation.Confirmation != spec.Confirmation || operation.Effects != spec.Effects ||
			operation.Surface != contract {
			t.Fatalf("%s semantic drift: descriptor=%#v spec=%#v", operation.ID, operation, spec)
		}
		if operation.Presentation.Operation != operation.ID ||
			operation.Presentation.Confirmation != spec.Confirmation.Mode {
			t.Fatalf("%s presentation drift: %#v", operation.ID, operation.Presentation)
		}
		if contract.State == capability.SurfaceExempt {
			if operation.Readiness.Ready || operation.Readiness.UnavailableReason == "" {
				t.Fatalf("%s exempt readiness=%#v", operation.ID, operation.Readiness)
			}
		} else if operation.ID == capability.AuthMCPRotate {
			if !operation.Readiness.Ready && operation.Readiness.UnavailableReason == "" {
				t.Fatalf("MCP rotation readiness lacks a reason: %#v", operation.Readiness)
			}
		} else if protectedTunnelCredentialOnly(operation.ID) {
			if operation.Readiness.Ready || operation.Readiness.UnavailableReason == "" {
				t.Fatalf("generic tunnel key entry %s advertised readiness: %#v", operation.ID, operation.Readiness)
			}
		} else if legacyCloudflareAssetAction(operation.ID) {
			if operation.Readiness.Ready || operation.Readiness.UnavailableReason == "" {
				t.Fatalf("retired Cloudflare asset action %s advertised Desktop readiness: %#v", operation.ID, operation.Readiness)
			}
		} else if _, routed := desktopStreamOperations[operation.ID]; routed {
			// Stream operations are ready only through their owner subscription.
			if operation.Readiness.Ready || operation.Readiness.UnavailableReason == "" {
				t.Fatalf("%s advertised readiness without an owner stream: %#v", operation.ID, operation.Readiness)
			}
		} else if !operation.Readiness.Ready {
			t.Fatalf("%s bound Desktop operation unexpectedly unavailable: %#v", operation.ID, operation.Readiness)
		}
	}
	for id := range want {
		if !seen[id] {
			t.Fatalf("Desktop capability coverage missing %s", id)
		}
	}
}

func TestOperationCatalogFailsClosedWhenCanonicalBindingIsMissing(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.StatusOverview: true}}
	catalog := BuildOperationCatalog(dispatcher)
	var workspace OperationDescriptor
	for _, operation := range catalog.Operations {
		if operation.ID == capability.WorkspaceList {
			workspace = operation
			break
		}
	}
	if workspace.ID == "" {
		t.Fatal("workspace.list missing from Desktop catalog")
	}
	if workspace.Readiness.Ready || workspace.Readiness.UnavailableReason == "" {
		t.Fatalf("unbound workspace.list readiness=%#v", workspace.Readiness)
	}
}

func TestOperationCatalogPagesStayWithinProtocolPayloadBudget(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{}}
	for _, spec := range capability.All() {
		dispatcher.bound[spec.ID] = true
	}
	full := BuildOperationCatalog(dispatcher)
	for offset := 0; offset < len(full.Operations); offset += maxOperationCatalogLimit {
		page := BuildOperationCatalogPage(dispatcher, OperationCatalogRequest{Offset: offset, Limit: maxOperationCatalogLimit})
		data, err := json.Marshal(page)
		if err != nil {
			t.Fatal(err)
		}
		if len(data) > desktopprotocol.MaxPayloadBytes {
			t.Fatalf("catalog page offset=%d bytes=%d exceeds %d", offset, len(data), desktopprotocol.MaxPayloadBytes)
		}
	}
}

func TestDesktopInvokeUsesCanonicalDispatcherContextAndConfirmation(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.StatusOverview:    true,
		capability.WorkspaceRegister: true,
		capability.WorkspacePurge:    true,
		capability.LogsClear:         true,
		capability.RequestApprove:    true,
		capability.RuntimeRestart:    true,
		capability.WorkspaceShow:     true,
		capability.ManagedAgentList:  true,
	}}

	representative := []capability.ID{
		capability.StatusOverview,
		capability.WorkspaceRegister,
		capability.RequestApprove,
		capability.RuntimeRestart,
		capability.WorkspaceShow,
		capability.ManagedAgentList,
	}
	for _, operation := range representative {
		spec, _ := capability.Lookup(operation)
		payload := InvokePayload{Input: json.RawMessage(`{}`)}
		if spec.Confirmation.Mode == capability.ConfirmationRequired || spec.Confirmation.Mode == capability.ConfirmationReview {
			payload.Confirmed = true
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(operation), raw); err != nil {
			t.Fatalf("%s dispatch: %v", operation, err)
		}
	}

	before := dispatcher.callCount()
	raw, _ := json.Marshal(InvokePayload{Input: json.RawMessage(`{"Target":"ws_example","Confirm":true}`)})
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.WorkspacePurge), raw); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed destructive error=%v", err)
	}
	if dispatcher.callCount() != before {
		t.Fatal("unconfirmed destructive operation reached canonical dispatcher")
	}

	raw, _ = json.Marshal(InvokePayload{
		Input:     json.RawMessage(`{"Target":"ws_example","Confirm":true}`),
		Confirmed: true,
	})
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.WorkspacePurge), raw); err != nil {
		t.Fatal(err)
	}
	before = dispatcher.callCount()
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.LogsClear), nil); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed recommended-destructive error=%v", err)
	}
	if dispatcher.callCount() != before {
		t.Fatal("recommended destructive operation reached dispatcher without confirmation")
	}
	confirmedLogs, _ := json.Marshal(InvokePayload{Confirmed: true})
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.LogsClear), confirmedLogs); err != nil {
		t.Fatal(err)
	}

	dispatcher.mu.Lock()
	defer dispatcher.mu.Unlock()
	for _, iface := range dispatcher.ifaces {
		if iface != application.OperationInterfaceDesktop {
			t.Fatalf("dispatch interface=%q want desktop", iface)
		}
	}
}

func TestOperationCatalogRequestRejectsUnknownPaginationFields(t *testing.T) {
	if _, err := decodeOperationCatalogRequest(json.RawMessage(`{"offset":0,"cursor":"spoof"}`)); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unknown pagination field error=%v", err)
	}
}

func TestDesktopInvokeRejectsSemanticAndInterfaceSpoofFields(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.StatusOverview: true,
	}}
	for _, raw := range []json.RawMessage{
		json.RawMessage(`{"authorization":"agent"}`),
		json.RawMessage(`{"risk":"none"}`),
		json.RawMessage(`{"interface":"mcp"}`),
		json.RawMessage(`{"input":{},"unexpected":true}`),
	} {
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.StatusOverview), raw); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
			t.Fatalf("spoof payload %s error=%v", raw, err)
		}
	}
	if dispatcher.callCount() != 0 {
		t.Fatalf("semantic spoof reached dispatcher: %d", dispatcher.callCount())
	}
}

func TestDesktopInvokeRejectsUnknownAgentAndUnboundOperations(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.StatusOverview: true,
	}}
	for _, test := range []struct {
		name string
		id   capability.ID
	}{
		{name: "unknown", id: capability.ID("unknown.operation")},
		{name: "agent audience", id: capability.ShellRun},
		{name: "unbound", id: capability.WorkspaceList},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := dispatchDesktopOperation(t.Context(), dispatcher, string(test.id), nil)
			if application.ErrorCodeOf(err) != application.ErrorUnsupported {
				t.Fatalf("error=%v semantics=%#v", err, application.ErrorSemanticsOf(err))
			}
		})
	}
	if dispatcher.callCount() != 0 {
		t.Fatalf("rejected operations reached dispatcher: %d", dispatcher.callCount())
	}
}

func TestDesktopWorkspaceInvokePreservesCanonicalAliasResolution(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	workspaceRoot := t.TempDir()
	store := filepath.Join(configRoot, "workspaces.json")
	manager := workspace.NewManager(store)
	registered, err := manager.Register(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(store)
	if err != nil {
		t.Fatal(err)
	}
	var persisted struct {
		Version    int                   `json:"version"`
		Workspaces []workspace.Workspace `json:"workspaces"`
	}
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	if len(persisted.Workspaces) != 1 {
		t.Fatalf("workspaces=%d", len(persisted.Workspaces))
	}
	legacyID := "ws_legacy_desktop"
	persisted.Workspaces[0].LegacyIDs = []string{legacyID}
	data, err = json.Marshal(persisted)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(store, data, 0600); err != nil {
		t.Fatal(err)
	}

	dispatcher := application.NewDispatcher()
	service := application.NewWorkspaceService(workspace.NewManager(store), func(context.Context) error { return nil })
	if err := application.BindWorkspaceOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(InvokePayload{Input: json.RawMessage(`{"ID":"` + legacyID + `"}`)})
	if err != nil {
		t.Fatal(err)
	}
	value, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.WorkspaceShow), payload)
	if err != nil {
		t.Fatal(err)
	}
	view, ok := value.(application.WorkspaceView)
	if !ok {
		t.Fatalf("workspace response type=%T", value)
	}
	if view.ID != registered.ID || view.Path != registered.Path {
		t.Fatalf("workspace alias resolved to %#v want id=%s path=%s", view, registered.ID, registered.Path)
	}

	pathPayload, _ := json.Marshal(InvokePayload{Input: json.RawMessage(`{"ID":` + string(mustJSON(t, workspaceRoot)) + `}`)})
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.WorkspaceShow), pathPayload); application.ErrorCodeOf(err) != application.ErrorNotFound {
		t.Fatalf("workspace path was reinterpreted as an id: %v", err)
	}
}

func TestApplicationErrorsMapToStableDesktopProtocolErrors(t *testing.T) {
	cases := []struct {
		name      string
		err       error
		code      string
		stale     bool
		retryable bool
	}{
		{"invalid", &application.OperationError{Code: application.ErrorInvalidArgument, Err: errors.New("private input")}, "invalid_argument", false, false},
		{"not found", &application.OperationError{Code: application.ErrorNotFound, Err: errors.New("private id")}, "not_found", false, false},
		{"conflict", &application.OperationError{Code: application.ErrorConflict, Retryable: true, Stale: true, Err: errors.New("private generation")}, "conflict", true, true},
		{"unavailable", &application.OperationError{Code: application.ErrorUnavailable, Err: errors.New("private backend")}, "unavailable", false, true},
		{"unsupported", &application.OperationError{Code: application.ErrorUnsupported, Err: errors.New("private operation")}, "unsupported", false, false},
		{"cancelled", context.Canceled, "cancelled", false, false},
		{"timeout", context.DeadlineExceeded, "timeout", false, true},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			got := protocolErrorFromApplication(test.err)
			if got == nil || string(got.Code) != test.code || got.Stale != test.stale || got.Retryable != test.retryable {
				t.Fatalf("protocol error=%#v", got)
			}
			if got.Message == "" || got.Message == test.err.Error() {
				t.Fatalf("protocol error leaked or omitted raw error: %#v", got)
			}
		})
	}
}

func TestDesktopCanonicalReadOwnersAndTypedPayloads(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	definition, ok := doctor.DefinitionFor(doctor.ComponentConfigOverview)
	if !ok {
		t.Fatal("doctor definition missing")
	}
	probes := 0
	service, err := application.NewDoctorServiceWithProviders(doctor.ProviderFunc{
		Definition: definition.ProviderSpec(),
		Run: func(context.Context) (doctor.Component, error) {
			probes++
			return doctor.Component{State: doctor.StateHealthy, Severity: doctor.SeverityInfo, Summary: "isolated config probe"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := tools.NewRuntimeChecked()
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindDoctorOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		Tools: application.NewToolInventoryServiceWithRuntime(runtime),
	}); err != nil {
		t.Fatal(err)
	}
	ids := []capability.ID{capability.DoctorRead, capability.RuntimeServiceList, capability.ToolInventoryRead}
	for _, id := range ids {
		spec, found := capability.Lookup(id)
		owner, owned := capability.CanonicalOwnerFor(id)
		if !found || !owned || owner == "" || !dispatcher.Bound(id) || spec.Kind != capability.KindQuery ||
			!spec.Effects.ReadOnly || !spec.Effects.Idempotent ||
			spec.Authorization != capability.AuthorizationOperator || requiresDesktopConfirmation(spec) {
			t.Fatalf("invalid owner or read semantics for %s: owner=%q spec=%#v", id, owner, spec)
		}
	}
	invoke := func(id capability.ID) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{
			Input: json.RawMessage(`{}`),
		}))
	}
	value, err := invoke(capability.DoctorRead)
	if err != nil {
		t.Fatal(err)
	}
	report, ok := value.(doctor.Report)
	if !ok || len(report.Components) != 1 || report.Components[0].ID != doctor.ComponentConfigOverview ||
		report.Components[0].Summary != "isolated config probe" || !report.Healthy || probes != 1 {
		t.Fatalf("doctor owner payload=%#v probes=%d", value, probes)
	}
	value, err = invoke(capability.ToolInventoryRead)
	if err != nil {
		t.Fatal(err)
	}
	inventory, ok := value.([]tools.Schema)
	if !ok || len(inventory) == 0 || !reflect.DeepEqual(inventory, runtime.ListTools()) {
		t.Fatalf("tool owner payload=%T %#v", value, value)
	}
	for _, schema := range inventory {
		if schema.Name == "" || !json.Valid(schema.InputSchema) {
			t.Fatalf("invalid tool schema=%#v", schema)
		}
	}
	if probes != 1 {
		t.Fatalf("tool read executed doctor provider: %d", probes)
	}
	// The real runtime service owner requires a live runtimecontrol /services endpoint.
	value, err = invoke(capability.RuntimeServiceList)
	if err == nil {
		if _, ok := value.(application.RuntimeServiceListResult); !ok {
			t.Fatalf("service list payload=%T", value)
		}
	} else if value != nil {
		t.Fatalf("unavailable runtime returned partial value=%#v err=%v", value, err)
	}
	if probes != 1 {
		t.Fatalf("service list executed doctor provider: %d", probes)
	}
}

func TestDesktopCanonicalReadsRejectMalformedUnauthorizedAndUnavailable(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dispatcher := application.NewDispatcher()
	service, err := application.NewDoctorServiceWithProviders()
	if err != nil {
		t.Fatal(err)
	}
	if err := application.BindDoctorOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.DoctorRead, capability.RuntimeServiceList, capability.ToolInventoryRead} {
		t.Run(string(id), func(t *testing.T) {
			for _, tc := range []struct {
				name string
				raw  json.RawMessage
			}{
				{"trailing envelope", json.RawMessage(`{"input":{}} true`)},
				{"unauthorized operator spoof", json.RawMessage(`{"input":{},"authorization":"operator"}`)},
				{"interface spoof", json.RawMessage(`{"input":{},"interface":"mcp"}`)},
				{"invalid confirmation", json.RawMessage(`{"confirmed":"true"}`)},
				{"malformed JSON", json.RawMessage(`{"input":{invalid}}`)},
			} {
				t.Run(tc.name, func(t *testing.T) {
					value, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), tc.raw)
					if value != nil || application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
						t.Fatalf("invalid request dispatched: value=%#v err=%v", value, err)
					}
				})
			}
			value, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), string(id), nil)
			if value != nil || application.ErrorCodeOf(err) != application.ErrorUnsupported {
				t.Fatalf("unbound operation dispatched: value=%#v err=%v", value, err)
			}
		})
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
