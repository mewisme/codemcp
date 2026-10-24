package tools

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestPonytailCallObservationRedactsPromptFromPriorRequestEnvelope(t *testing.T) {
	const prompt = "private-ponytail-prompt-🔒"
	args := map[string]any{"workspace_id": "ws_test", "action": "refresh", "prompt": prompt}
	oldEnvelope := map[string]any{
		"name": "ponytail_turn", "arguments": args,
		"trace": map[string]any{"unfiltered_prompt": prompt},
	}
	oldRequest := map[string]any{
		"jsonrpc": "2.0", "id": "call_1", "method": "tools/call",
		"params": oldEnvelope, "previous_request": map[string]any{"prompt": prompt},
	}
	ctx := WithCallDetails(context.Background(), "tools/call", oldEnvelope)
	ctx = WithCallRequest(ctx, oldRequest)
	raw := callRaw(ctx, "tunnel", "ponytail_turn", args)

	wantArgs := map[string]any{
		"workspace_id": "ws_test", "action": "refresh", "prompt_bytes": len([]byte(prompt)),
	}
	wantEnvelope := map[string]any{"name": "ponytail_turn", "arguments": wantArgs}
	wantRequest := map[string]any{
		"jsonrpc": "2.0", "id": "call_1", "method": "tools/call", "params": wantEnvelope,
	}
	for key, want := range map[string]any{
		"arguments": wantArgs, "params": wantEnvelope, "request": wantRequest,
	} {
		if !reflect.DeepEqual(raw[key], want) {
			t.Errorf("%s = %#v, want %#v", key, raw[key], want)
		}
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), prompt) || strings.Contains(string(encoded), `"prompt"`) {
		t.Fatalf("ponytail observation retained raw prompt: %s", encoded)
	}
	if args["prompt"] != prompt || oldEnvelope["trace"].(map[string]any)["unfiltered_prompt"] != prompt || oldRequest["previous_request"].(map[string]any)["prompt"] != prompt {
		t.Fatal("observability mutated the original request")
	}
}

func TestPonytailCallObservationReplacesMalformedPriorRequestEnvelope(t *testing.T) {
	const prompt = "previous-raw-ponytail-prompt"
	args := map[string]any{"workspace_id": "ws_test", "prompt": prompt}
	ctx := WithCallRequest(context.Background(), map[string]any{
		"method": "tools/call", "params": []any{prompt}, "debug": prompt,
	})
	raw := callRaw(ctx, "http", "ponytail_turn", args)
	wantArgs := map[string]any{"workspace_id": "ws_test", "action": "turn", "prompt_bytes": len(prompt)}
	wantRequest := map[string]any{
		"method": "tools/call",
		"params": map[string]any{"name": "ponytail_turn", "arguments": wantArgs},
	}
	if !reflect.DeepEqual(raw["request"], wantRequest) || !reflect.DeepEqual(raw["arguments"], wantArgs) {
		t.Fatalf("prior ponytail request was not replaced: %#v", raw)
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), prompt) {
		t.Fatalf("prior ponytail request leaked prompt: %s", encoded)
	}
}
