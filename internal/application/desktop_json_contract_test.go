package application

import (
	"bytes"
	"encoding/json"
	"io"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/projectcontext"
)

// These fixtures mirror the concrete JSON payloads sent by the Desktop
// operator, workspace-management and Prompt launcher UIs. They deliberately
// include legacy PascalCase inputs where the Desktop contract still uses them.
// Do not silently rename a legacy field without updating the caller and this
// test: JSON Decoder.DisallowUnknownFields rejects near-matching snake_case.
func TestDesktopCanonicalInputJSONContracts(t *testing.T) {
	cases := []struct {
		operation capability.ID
		payload   string
		want      any
	}{
		{capability.WorkspaceRegister, `{"Path":"/repo"}`, WorkspaceRegisterInput{Path: "/repo"}},
		{capability.WorkspaceRelocate, `{"workspace_id":"ws_one","path":"/repo/new"}`, WorkspaceRelocateRequest{ID: "ws_one", Path: "/repo/new"}},
		{capability.WorkspaceShow, `{"ID":"ws_one"}`, WorkspaceIDInput{ID: "ws_one"}},
		{capability.WorkspaceUnregister, `{"ID":"ws_one"}`, WorkspaceIDInput{ID: "ws_one"}},
		{capability.WorkspacePurge, `{"Target":"ws_one","Confirm":true}`, WorkspacePurgeInput{Target: "ws_one", Confirm: true}},
		{capability.WorkspaceAccessAdd, `{"ID":"ws_one","Path":"/repo/shared"}`, WorkspaceAccessInput{ID: "ws_one", Path: "/repo/shared"}},
		{capability.WorkspaceAccessRemove, `{"ID":"ws_one","Path":"/repo/shared"}`, WorkspaceAccessInput{ID: "ws_one", Path: "/repo/shared"}},
		{capability.WorkspaceContainerCreate, `{"Name":"team"}`, WorkspaceContainerInput{Name: "team"}},
		{capability.WorkspaceContainerRename, `{"ID":"wsc_one","Name":"renamed"}`, WorkspaceContainerInput{ID: "wsc_one", Name: "renamed"}},
		{capability.WorkspaceContainerDelete, `{"ID":"wsc_one"}`, WorkspaceIDInput{ID: "wsc_one"}},
		{capability.WorkspaceContainerAdd, `{"ContainerID":"wsc_one","WorkspaceIDs":["ws_one"]}`, WorkspaceContainerMembershipInput{ContainerID: "wsc_one", WorkspaceIDs: []string{"ws_one"}}},
		{capability.WorkspaceContainerRemove, `{"ContainerID":"wsc_one","WorkspaceIDs":["ws_one"]}`, WorkspaceContainerMembershipInput{ContainerID: "wsc_one", WorkspaceIDs: []string{"ws_one"}}},
		{capability.ProjectContextRead, `{"WorkspaceID":"ws_one","Options":{}}`, ProjectContextInput{WorkspaceID: "ws_one"}},
		{capability.ProjectContextRead, `{"WorkspaceID":"ws_one","Options":{"Path":"src","MaxInstructionBytes":32768,"MaxSectionBytes":16384,"MaxLinesPerSection":200,"MemoryQuery":"security","MaxMemoryEntries":12,"MaxMemoryBytes":8192,"IncludeGit":false,"IncludeMemory":true,"IncludeSkills":true}}`, ProjectContextInput{WorkspaceID: "ws_one", Options: projectcontext.Options{Path: "src", MaxInstructionBytes: 32768, MaxSectionBytes: 16384, MaxLinesPerSection: 200, MemoryQuery: "security", MaxMemoryEntries: 12, MaxMemoryBytes: 8192, IncludeGit: false, IncludeMemory: true, IncludeSkills: true}}},
		{capability.IntegrationCodeGraphWorkspaceStatus, `{"workspace_id":"ws_one","path":"src"}`, CodeGraphWorkspaceInput{WorkspaceID: "ws_one", Path: "src"}},
		{capability.IntegrationCodeGraphWorkspaceInit, `{"workspace_id":"ws_one"}`, CodeGraphWorkspaceInput{WorkspaceID: "ws_one"}},
		{capability.IntegrationCodeGraphWorkspaceSync, `{"workspace_id":"ws_one","path":"src"}`, CodeGraphWorkspaceInput{WorkspaceID: "ws_one", Path: "src"}},
		{capability.PromptList, `{"workspace_id":"ws_one"}`, PromptListInput{WorkspaceID: "ws_one"}},
		{capability.PromptGet, `{"workspace_id":"ws_one","name":"commit","arguments":{}}`, PromptGetInput{WorkspaceID: "ws_one", Name: "commit", Arguments: map[string]string{}}},
		{capability.ManagedAgentList, `{"workspace_id":"ws_one"}`, ManagedAgentListInput{WorkspaceID: "ws_one"}},
		{capability.ManagedAgentGet, `{"agent_id":"agent_one"}`, ManagedAgentIDInput{AgentID: "agent_one"}},
		{capability.ManagedAgentCancel, `{"agent_id":"agent_one"}`, ManagedAgentIDInput{AgentID: "agent_one"}},
		{capability.ManagedAgentSend, `{"agent_id":"agent_one","message":"continue"}`, ManagedAgentSendInput{AgentID: "agent_one", Message: "continue"}},
		{capability.ManagedAgentSpawn, `{"workspace_id":"ws_one","prompt":"Commit changes"}`, ManagedAgentSpawnInput{WorkspaceID: "ws_one", Prompt: "Commit changes"}},
		{capability.ManagedAgentSpawn, `{"workspace_id":"ws_one","prompt":"Review files","backend":"chatgpt-web","model":"gpt-6"}`, ManagedAgentSpawnInput{WorkspaceID: "ws_one", Prompt: "Review files", Backend: "chatgpt-web", Model: "gpt-6"}},
		{capability.ManagedAgentSpawn, `{"workspace_id":"ws_one","prompt":"Review files","backend":"chatgpt-web","effort":"high"}`, ManagedAgentSpawnInput{WorkspaceID: "ws_one", Prompt: "Review files", Backend: "chatgpt-web", Effort: "high"}},
		{capability.ManagedAgentSpawn, `{"workspace_id":"ws_one","prompt":"Review files","backend":"chatgpt-web","connector_name":"HWSL"}`, ManagedAgentSpawnInput{WorkspaceID: "ws_one", Prompt: "Review files", Backend: "chatgpt-web", ConnectorName: "HWSL"}},
		{capability.ManagedAgentWait, `{"agent_id":"agent_one","after_revision":4,"timeout_ms":1000}`, ManagedAgentWaitInput{AgentID: "agent_one", AfterRevision: 4, TimeoutMS: 1000}},
		{capability.RequestExplanationView, `{"id":"req_one"}`, ApprovalExplanationReadInput{ID: "req_one"}},
		{capability.RequestExplain, `{"id":"req_one","retry":true}`, ApprovalExplainInput{ID: "req_one", Retry: true}},
		{capability.RequestView, `{"ID":"req_one"}`, RequestIDInput{ID: "req_one"}},
		{capability.RequestApprove, `{"ID":"req_one","Reason":"ok","AllowSimilar":false}`, RequestResolutionInput{ID: "req_one", Reason: "ok"}},
		{capability.RequestApprove, `{"ID":"req_one","Reason":"","AllowSimilar":true}`, RequestResolutionInput{ID: "req_one", AllowSimilar: true}},
		{capability.RequestDeny, `{"ID":"req_one","Reason":"no","AllowSimilar":false}`, RequestResolutionInput{ID: "req_one", Reason: "no"}},
		{capability.RequestGrantList, `{"workspace_id":"ws_one"}`, RuntimeGrantInput{WorkspaceID: "ws_one"}},
		{capability.RequestGrantRevoke, `{"id":"req_one","workspace_id":"ws_one"}`, RuntimeGrantInput{ID: "req_one", WorkspaceID: "ws_one"}},
		{capability.ActivityView, `{"call_id":"call_one","workspace_id":"ws_one"}`, ActivityViewInput{CallID: "call_one", WorkspaceID: "ws_one"}},
		{capability.ConfigList, `{"Prefix":"notifications.","IncludeCatalog":true}`, ConfigListInput{Prefix: "notifications.", IncludeCatalog: true}},
		{capability.ConfigGet, `{"Key":"notifications.enabled","Why":true}`, ConfigGetInput{Key: "notifications.enabled", Why: true}},
		{capability.ConfigSet, `{"Action":"set","Key":"notifications.enabled","Value":"false"}`, ConfigSetInput{Action: "set", Key: "notifications.enabled", Value: "false"}},
		{capability.CompletionCurrent, `{"workspace_id":"ws_one"}`, CompletionWorkspaceInput{WorkspaceID: "ws_one"}},
		{capability.ExecutionList, `{"workspace_id":"ws_one","limit":100}`, ExecutionOperatorInput{WorkspaceID: "ws_one", Limit: 100}},
		{capability.ExecutionView, `{"workspace_id":"ws_one","execution_id":"exec_one"}`, ExecutionOperatorInput{WorkspaceID: "ws_one", ExecutionID: "exec_one"}},
		{capability.ExecutionFeed, `{"workspace_id":"ws_one"}`, ExecutionOperatorInput{WorkspaceID: "ws_one"}},
		{capability.ProcessList, `{"workspace_id":"ws_one"}`, ProcessInput{WorkspaceID: "ws_one"}},
		{capability.ProcessView, `{"workspace_id":"ws_one","id":"process_one"}`, ProcessInput{WorkspaceID: "ws_one", ID: "process_one"}},
		{capability.ProcessClear, `{"workspace_id":"ws_one","id":"process_one"}`, ProcessInput{WorkspaceID: "ws_one", ID: "process_one"}},
		{capability.CompletionList, `{"workspace_id":"ws_one","limit":100}`, CompletionWorkspaceInput{WorkspaceID: "ws_one", Limit: 100}},
		{capability.CompletionView, `{"workspace_id":"ws_one","id":"completion_one"}`, CompletionDetailInput{WorkspaceID: "ws_one", ID: "completion_one"}},
		{capability.CompletionDoctor, `{"workspace_id":"ws_one"}`, CompletionWorkspaceInput{WorkspaceID: "ws_one"}},
		{capability.CompletionFeed, `{"workspace_id":"ws_one","limit":100}`, CompletionWorkspaceInput{WorkspaceID: "ws_one", Limit: 100}},
		{capability.IntegrationChatGPTWebLogout, `{"force":true}`, ChatGPTWebLogoutInput{Force: true}},
	}
	for _, tc := range cases {
		t.Run(string(tc.operation), func(t *testing.T) {
			got := reflect.New(reflect.TypeOf(tc.want))
			decoder := json.NewDecoder(bytes.NewReader([]byte(tc.payload)))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(got.Interface()); err != nil {
				t.Fatalf("Desktop input does not match Go operation schema: %v", err)
			}
			var trailing any
			if err := decoder.Decode(&trailing); err != io.EOF {
				t.Fatalf("Desktop input contains trailing JSON: %v", err)
			}
			if !reflect.DeepEqual(got.Elem().Interface(), tc.want) {
				t.Fatalf("Desktop input silently dropped fields: got=%#v want=%#v", got.Elem().Interface(), tc.want)
			}
			rawMap := map[string]json.RawMessage{}
			if err := json.Unmarshal([]byte(tc.payload), &rawMap); err != nil {
				t.Fatal(err)
			}
			rawMap["__unknown_schema_field__"] = json.RawMessage("true")
			invalid, err := json.Marshal(rawMap)
			if err != nil {
				t.Fatal(err)
			}
			rejected := json.NewDecoder(bytes.NewReader(invalid))
			rejected.DisallowUnknownFields()
			if err := rejected.Decode(reflect.New(reflect.TypeOf(tc.want)).Interface()); err == nil {
				t.Fatal("strict schema decoder accepted an unknown input field")
			}
		})
	}
}

func TestDesktopEmptyApprovalListsEncodeAsArrays(t *testing.T) {
	raw, err := json.Marshal(nonNilApprovalRequests(nil))
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "[]" {
		t.Fatalf("empty approval list emitted %s instead of []", raw)
	}
}

func TestDesktopCanonicalOutputJSONContracts(t *testing.T) {
	cases := []struct {
		name   string
		value  any
		fields []string
		absent []string
	}{
		{"workspace", WorkspaceView{ID: "ws_one", Path: "/repo", Available: true}, []string{"id", "path", "available"}, []string{"ID", "Path", "allow_dirs"}},
		{"container", WorkspaceContainerView{ID: "wsc_one", Name: "team", WorkspaceIDs: []string{"ws_one"}}, []string{"id", "name", "workspace_ids"}, []string{"ID", "WorkspaceIDs"}},
		{"prompt", instructioncontext.ScopedPrompt{Definition: instructioncontext.PromptDefinition{Version: 1, Name: "commit"}}, []string{"scope", "definition"}, []string{"Scope", "Definition"}},
		{"process-clear", ProcessClearResult{Deleted: true}, []string{"deleted"}, []string{"Deleted"}},
		{"health", HealthStatus{OK: true}, []string{"ok"}, []string{"OK", "AdminAuthEnabled", "admin_auth_enabled"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.value)
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]json.RawMessage
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Fatal(err)
			}
			for _, key := range tc.fields {
				if _, ok := got[key]; !ok {
					t.Errorf("canonical output %q missing; JSON=%s", key, raw)
				}
			}
			for _, key := range tc.absent {
				if _, ok := got[key]; ok {
					t.Errorf("unexpected output field %q; JSON=%s", key, raw)
				}
			}
		})
	}
}
