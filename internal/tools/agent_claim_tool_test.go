package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

type claimToolBackend struct{}

func (claimToolBackend) ID() managedagent.BackendID { return "claim-test" }
func (claimToolBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 5}}, nil
}
func (claimToolBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	return string(request.AgentID), nil
}
func (claimToolBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (claimToolBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	return managedagent.BackendSnapshot{Phase: managedagent.BackendPhaseWorking}, nil
}
func (claimToolBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (claimToolBackend) Close(context.Context, managedagent.Handle) error  { return nil }

func newClaimToolRuntime(t *testing.T) (*Runtime, string, string, managedagent.Snapshot, managedagent.ClaimCredential) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	first, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.RegisterBackend(claimToolBackend{}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(t.Context(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{
			WorkspaceID: first.ID,
			Prompt:      "claim security test",
			Backend:     "claim-test",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	return runtime, first.ID, second.ID, spawned, credential
}

func TestAgentClaimBindsExactWorkspaceAndClearsOrdinaryGrants(t *testing.T) {
	runtime, workspaceID, otherWorkspaceID, spawned, credential := newClaimToolRuntime(t)
	childCtx := WithMCPSessionID(context.Background(), "managed-child-session")

	if _, err := runtime.ResolveWorkspaceAccess(childCtx, otherWorkspaceID); err != nil {
		t.Fatalf("pre-claim ordinary access failed: %v", err)
	}
	if access, ok := runtime.SessionAccess.Lookup("managed-child-session"); !ok || len(access.Workspaces) != 1 {
		t.Fatalf("pre-claim access=%#v ok=%t", access, ok)
	}

	missingSession, err := runtime.Call(context.Background(), AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !missingSession.IsError || !strings.Contains(missingSession.Content[0].Text, "trusted controller identity") {
		t.Fatalf("missing-session claim=%#v", missingSession)
	}

	extraWorkspace, err := runtime.Call(childCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(), "workspace_id": otherWorkspaceID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !extraWorkspace.IsError || !strings.Contains(extraWorkspace.Content[0].Text, "unsupported") {
		t.Fatalf("claim accepted caller workspace=%#v", extraWorkspace)
	}

	claimed, err := runtime.Call(childCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || claimed.IsError {
		t.Fatalf("claim err=%v result=%#v", err, claimed)
	}
	value, ok := claimed.StructuredContent.(AgentClaimResult)
	if !ok || value.WorkspaceID != workspaceID || value.AgentID != spawned.ID || !value.Claimed || value.AttemptGeneration != 1 {
		t.Fatalf("claim result=%#v", claimed.StructuredContent)
	}
	if _, ok := runtime.SessionAccess.Lookup("managed-child-session"); ok {
		t.Fatal("ordinary workspace grants remained after managed claim")
	}

	resolution, err := runtime.ResolveWorkspaceAccess(childCtx, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if resolution.WorkspaceID != workspaceID || resolution.SessionAccess != SessionWorkspaceAccessClaimed || resolution.SessionWorkspaceCount != 1 {
		t.Fatalf("claimed resolution=%#v", resolution)
	}
	if _, err := runtime.ResolveWorkspaceAccess(childCtx, otherWorkspaceID); err == nil || !strings.Contains(err.Error(), "bound to workspace") {
		t.Fatalf("claimed child escaped workspace: %v", err)
	}

	parentCtx := WithMCPSessionID(context.Background(), "ordinary-parent-session")
	if _, err := runtime.ResolveWorkspaceAccess(parentCtx, workspaceID); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.ResolveWorkspaceAccess(parentCtx, otherWorkspaceID); err != nil {
		t.Fatal(err)
	}
	if access, ok := runtime.SessionAccess.Lookup("ordinary-parent-session"); !ok || len(access.Workspaces) != 2 {
		t.Fatalf("ordinary session behavior changed: %#v ok=%t", access, ok)
	}

	replayed, err := runtime.Call(WithMCPSessionID(context.Background(), "replay-session"), AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !replayed.IsError || !strings.Contains(replayed.Content[0].Text, managedagent.ErrClaimRejected.Error()) {
		t.Fatalf("claim replay=%#v", replayed)
	}
}

func TestAgentClaimWrongTokenDoesNotCreateAuthority(t *testing.T) {
	runtime, workspaceID, otherWorkspaceID, spawned, credential := newClaimToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "wrong-token-session")
	wrong := strings.Repeat("x", len(credential.Token()))
	result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": wrong,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsError {
		t.Fatalf("wrong token succeeded: %#v", result)
	}
	if _, ok := runtime.Agents.SessionBinding(RuntimeStateIdentity(ctx)); ok {
		t.Fatal("wrong token created managed child binding")
	}
	// An invalid claim must not silently create exact-workspace authority.
	if _, err := runtime.ResolveWorkspaceAccess(ctx, otherWorkspaceID); err != nil {
		t.Fatalf("invalid claim changed ordinary session behavior: %v", err)
	}
	if _, err := runtime.ResolveWorkspaceAccess(ctx, workspaceID); err != nil {
		t.Fatalf("ordinary session could not access another workspace: %v", err)
	}
}

func TestAgentClaimInactiveBindingRejectsWorkspaceAccess(t *testing.T) {
	runtime, workspaceID, _, spawned, credential := newClaimToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "terminal-child-session")
	result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || result.IsError {
		t.Fatalf("claim err=%v result=%#v", err, result)
	}
	if _, err := runtime.Agents.Cancel(t.Context(), managedagent.OperatorController(), spawned.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.ResolveWorkspaceAccess(ctx, workspaceID); err == nil || !strings.Contains(err.Error(), "no longer active") {
		t.Fatalf("inactive managed session retained workspace authority: %v", err)
	}
}

func TestAgentClaimObservabilityRedactsTokenAndDigest(t *testing.T) {
	runtime, _, _, spawned, credential := newClaimToolRuntime(t)
	var observations []CallObservation
	runtime.SetCallObserver(func(value CallObservation) {
		observations = append(observations, value)
	})
	ctx := WithMCPSessionID(context.Background(), "observed-child-session")
	result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || result.IsError {
		t.Fatalf("claim err=%v result=%#v", err, result)
	}
	data, err := json.Marshal(observations)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(credential.Token()))
	if strings.Contains(string(data), credential.Token()) || strings.Contains(string(data), hex.EncodeToString(digest[:])) {
		t.Fatalf("claim secret leaked into observations: %s", data)
	}
	if len(observations) == 0 {
		t.Fatal("claim produced no observation")
	}
	for _, observation := range observations {
		if observation.Tool != AgentClaimToolName {
			continue
		}
		raw, _ := json.Marshal(observation.Raw)
		if strings.Contains(string(raw), "\"token\"") {
			t.Fatalf("claim token field survived redaction: %s", raw)
		}
	}
}

func TestAgentClaimFailureActivityHasReasonAndAttemptWithoutLeakingToken(t *testing.T) {
	runtime, _, _, spawned, credential := newClaimToolRuntime(t)
	var observations []CallObservation
	runtime.SetCallObserver(func(value CallObservation) { observations = append(observations, value) })
	wrong := strings.Repeat("x", len(credential.Token()))
	badCtx := WithMCPSessionID(context.Background(), "invalid-claim-child")
	bad, err := runtime.Call(badCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": wrong,
	})
	if err != nil || !bad.IsError || !strings.Contains(bad.Content[0].Text, managedagent.ErrClaimRejected.Error()) {
		t.Fatalf("invalid claim result=%#v err=%v", bad, err)
	}
	if strings.Contains(bad.Content[0].Text, "invalid_token") {
		t.Fatal("untrusted tool response exposed structured claim diagnostic")
	}
	checkFinish := func(want string, generation uint64) {
		t.Helper()
		if len(observations) == 0 {
			t.Fatal("missing claim activity")
		}
		finish := observations[len(observations)-1]
		if finish.Phase != "finish" || finish.Tool != AgentClaimToolName {
			t.Fatalf("last call observation=%#v", finish)
		}
		claim, ok := finish.Raw["claim_diagnostic"].(map[string]any)
		if !ok || claim["origin"] != "server" || claim["reason_code"] != want ||
			claim["attempt_generation"] != generation || claim["agent_id"] != string(spawned.ID) {
			t.Fatalf("claim diagnostic=%#v want=%s/%d", claim, want, generation)
		}
	}
	checkFinish("invalid_token", 1)

	missing, err := runtime.Call(context.Background(), AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || !missing.IsError {
		t.Fatalf("missing identity result=%#v err=%v", missing, err)
	}
	finish := observations[len(observations)-1]
	claim, ok := finish.Raw["claim_diagnostic"].(map[string]any)
	if !ok || claim["reason_code"] != "missing_identity" {
		t.Fatalf("identity diagnostic=%#v", claim)
	}
	if _, exists := claim["attempt_generation"]; exists {
		t.Fatal("missing identity incorrectly inferred a generation")
	}

	valid, err := runtime.Call(WithMCPSessionID(context.Background(), "valid-claim-child"), AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || valid.IsError {
		t.Fatalf("valid claim result=%#v err=%v", valid, err)
	}
	checkFinish("claimed", 1)

	replay, err := runtime.Call(WithMCPSessionID(context.Background(), "replayed-claim-child"), AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || !replay.IsError {
		t.Fatalf("replayed claim result=%#v err=%v", replay, err)
	}
	checkFinish("no_pending_claim", 1)

	data, err := json.Marshal(observations)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(credential.Token()))
	for _, secret := range []string{credential.Token(), wrong, hex.EncodeToString(digest[:]), "valid-claim-child", "invalid-claim-child"} {
		if strings.Contains(string(data), secret) {
			t.Fatalf("claim activity leaked a credential/session identity: %s", data)
		}
	}
}

func TestAgentClaimInactiveSessionPreflightIsDiagnosedAndCannotStealNewAgent(t *testing.T) {
	runtime, workspaceID, _, first, firstCredential := newClaimToolRuntime(t)
	staleCtx := WithMCPSessionID(context.Background(), "previous-child-session")
	claimed, err := runtime.Call(staleCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(first.ID), "token": firstCredential.Token(),
	})
	if err != nil || claimed.IsError {
		t.Fatalf("first claim result=%#v err=%v", claimed, err)
	}
	if _, err := runtime.Agents.Cancel(t.Context(), managedagent.OperatorController(), first.ID); err != nil {
		t.Fatal(err)
	}
	second, err := runtime.Agents.Spawn(t.Context(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: workspaceID, Backend: "claim-test", Prompt: "new child"},
	})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(second.ID)
	if err != nil {
		t.Fatal(err)
	}
	var finishes []CallObservation
	runtime.SetCallObserver(func(value CallObservation) {
		if value.Tool == AgentClaimToolName && value.Phase == "finish" {
			finishes = append(finishes, value)
		}
	})
	denied, err := runtime.Call(staleCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(second.ID), "token": credential.Token(),
	})
	if err != nil || !denied.IsError {
		t.Fatalf("inactive session unexpectedly claimed a second agent: %#v err=%v", denied, err)
	}
	if len(finishes) != 1 {
		t.Fatalf("unexpected finish count=%d", len(finishes))
	}
	diagnostic, ok := finishes[0].Raw["claim_diagnostic"].(map[string]any)
	if !ok || diagnostic["reason_code"] != "session_reused" || diagnostic["attempt_generation"] != uint64(1) {
		t.Fatalf("inactive-session diagnostic=%#v", diagnostic)
	}
	if _, exists := runtime.Agents.SessionBinding(RuntimeStateIdentity(WithMCPSessionID(context.Background(), "fresh-child-session"))); exists {
		t.Fatal("failed preflight unexpectedly installed authority")
	}
	allowed, err := runtime.Call(WithMCPSessionID(context.Background(), "fresh-child-session"), AgentClaimToolName, map[string]any{
		"agent_id": string(second.ID), "token": credential.Token(),
	})
	if err != nil || allowed.IsError {
		t.Fatalf("valid independent session was rejected: %#v err=%v", allowed, err)
	}
	data, err := json.Marshal(finishes)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), credential.Token()) {
		t.Fatalf("claim token leaked in preflight diagnostic: %s", data)
	}
}

func TestAgentClaimToolSchemaIsStrictAndWorkspaceFree(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	schema, ok := runtime.Registry.Schema(AgentClaimToolName)
	if !ok {
		t.Fatal("agent_claim schema missing")
	}
	text := string(schema.InputSchema)
	for _, expected := range []string{`"agent_id"`, `"token"`, `"additionalProperties":false`, `"minLength":40`, `"maxLength":80`} {
		if !strings.Contains(text, expected) {
			t.Fatalf("agent_claim schema missing %s: %s", expected, text)
		}
	}
	if strings.Contains(text, "workspace_id") {
		t.Fatalf("agent_claim accepts caller-supplied workspace: %s", text)
	}
}

func TestAgentClaimRejectsMalformedTokenBeforeConsumption(t *testing.T) {
	runtime, _, _, spawned, credential := newClaimToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "malformed-token-session")
	for _, token := range []string{"short", strings.Repeat("x", 81)} {
		result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
			"agent_id": string(spawned.ID), "token": token,
		})
		if err != nil {
			t.Fatal(err)
		}
		if !result.IsError || !strings.Contains(result.Content[0].Text, "invalid length") {
			t.Fatalf("malformed token result=%#v", result)
		}
	}
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), "direct-valid-session"); err != nil {
		t.Fatalf("malformed tool calls consumed valid claim: %v", err)
	}
}

func TestAgentClaimToolRequiresExistingManagedAgent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	ctx := WithMCPSessionID(context.Background(), "unknown-agent-session")
	result, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
		"agent_id": "agent_0123456789abcdef", "token": strings.Repeat("x", 43),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsError || !strings.Contains(result.Content[0].Text, managedagent.ErrClaimRejected.Error()) {
		t.Fatalf("unknown agent claim=%#v", result)
	}
}
