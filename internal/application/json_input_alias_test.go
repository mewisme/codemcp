package application

import (
	"encoding/json"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
)

func assertWireInput[T any](t *testing.T, operation capability.ID, raw string, want T) {
	t.Helper()
	actual, err := decodeJSONInput[T](operation, json.RawMessage(raw))
	if err != nil {
		t.Fatalf("valid input %s rejected: %v", raw, err)
	}
	if !reflect.DeepEqual(actual, want) {
		t.Fatalf("field mismatch for %s: got %#v want %#v", raw, actual, want)
	}
}

func TestCanonicalInputSupportsPascalAndSnakeAliases(t *testing.T) {
	for _, raw := range []string{
		`{"WorkspaceID":"ws_one","ContainerIDs":["wsc_one"]}`,
		`{"workspace_id":"ws_one","container_ids":["wsc_one"]}`,
	} {
		assertWireInput(t, capability.WorkspaceContainerAdd, raw, WorkspaceContainerMembershipInput{
			WorkspaceID: "ws_one", ContainerIDs: []string{"wsc_one"},
		})
	}
	for _, raw := range []string{
		`{"WorkspaceID":"ws_one","Options":{}}`,
		`{"workspace_id":"ws_one","options":{}}`,
	} {
		assertWireInput(t, capability.ProjectContextRead, raw, ProjectContextInput{WorkspaceID: "ws_one"})
	}
	for _, raw := range []string{
		`{"IncludeCatalog":true,"Prefix":"notify"}`,
		`{"include_catalog":true,"prefix":"notify"}`,
	} {
		assertWireInput(t, capability.ConfigList, raw, ConfigListInput{IncludeCatalog: true, Prefix: "notify"})
	}
	for _, raw := range []string{
		`{"ExpectedValue":"old","CheckExpected":true}`,
		`{"expected_value":"old","check_expected":true}`,
	} {
		assertWireInput(t, capability.ConfigSet, raw, ConfigSetInput{ExpectedValue: "old", CheckExpected: true})
	}
	for _, raw := range []string{
		`{"ExpectedFingerprint":"abc","ID":"server"}`,
		`{"expected_fingerprint":"abc","id":"server"}`,
	} {
		assertWireInput(t, capability.UpstreamServerConfigure, raw, UpstreamIDInput{
			ID: "server", ExpectedFingerprint: "abc",
		})
	}
	for _, raw := range []string{
		`{"ID":"req","AllowSimilar":true}`,
		`{"id":"req","allow_similar":true}`,
	} {
		assertWireInput(t, capability.RequestApprove, raw, RequestResolutionInput{
			ID: "req", AllowSimilar: true,
		})
	}
	for _, raw := range []string{
		`{"Scope":{"WorkspaceID":"ws_one"}}`,
		`{"scope":{"workspace_id":"ws_one"}}`,
	} {
		assertWireInput(t, capability.SkillInventoryList, raw, SkillListRequest{
			Scope: SkillScopeRequest{WorkspaceID: "ws_one"},
		})
	}
}

func TestCanonicalInputAliasesStillFailClosed(t *testing.T) {
	for _, raw := range []string{
		`{"workspace_id":"ws_one","WorkspaceID":"ws_two"}`,
		`{"container_ids":["wsc_one"],"ContainerIDs":["wsc_two"]}`,
		`{"workspace_id":"ws_one","unexpected_field":"secret"}`,
		`{"workspace_id":"ws_one"} {"workspace_id":"ws_two"}`,
	} {
		if _, err := decodeJSONInput[WorkspaceContainerMembershipInput](capability.WorkspaceContainerAdd, json.RawMessage(raw)); err == nil {
			t.Errorf("accepted conflicting/invalid schema %s", raw)
		}
	}
	if _, err := decodeJSONInput[LLMProviderCredentialInput](
		capability.LLMProviderCredentialSet,
		json.RawMessage(`{"id":"provider","api_key":"secret"}`),
	); err == nil {
		t.Error("secret tagged json:- was accepted as input")
	}
}
