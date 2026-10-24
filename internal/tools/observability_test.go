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

func TestCavemanCallObservationRedactsPromptFromRequestEnvelope(t *testing.T) {
	const prompt = "private-caveman-prompt-🔒"
	args := map[string]any{"workspace_id": "ws_test", "action": "refresh", "prompt": prompt}
	oldEnvelope := map[string]any{
		"name": "caveman_turn", "arguments": args,
		"trace": map[string]any{"unfiltered_prompt": prompt},
	}
	oldRequest := map[string]any{
		"jsonrpc": "2.0", "id": "call_2", "method": "tools/call",
		"params": oldEnvelope, "previous_request": map[string]any{"prompt": prompt},
	}
	ctx := WithCallDetails(context.Background(), "tools/call", oldEnvelope)
	ctx = WithCallRequest(ctx, oldRequest)
	raw := callRaw(ctx, "tunnel", "caveman_turn", args)

	wantArgs := map[string]any{
		"workspace_id": "ws_test", "action": "refresh", "prompt_bytes": len([]byte(prompt)),
	}
	wantEnvelope := map[string]any{"name": "caveman_turn", "arguments": wantArgs}
	wantRequest := map[string]any{
		"jsonrpc": "2.0", "id": "call_2", "method": "tools/call", "params": wantEnvelope,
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
		t.Fatalf("caveman observation retained raw prompt: %s", encoded)
	}
	if args["prompt"] != prompt || oldEnvelope["trace"].(map[string]any)["unfiltered_prompt"] != prompt || oldRequest["previous_request"].(map[string]any)["prompt"] != prompt {
		t.Fatal("observability mutated the original request")
	}
}

func TestCavemanCallObservationReplacesMalformedPriorRequestEnvelope(t *testing.T) {
	const prompt = "previous-raw-caveman-prompt"
	args := map[string]any{"workspace_id": "ws_test", "prompt": prompt}
	ctx := WithCallRequest(context.Background(), map[string]any{
		"method": "tools/call", "params": []any{prompt}, "debug": prompt,
	})
	raw := callRaw(ctx, "http", "caveman_turn", args)
	wantArgs := map[string]any{"workspace_id": "ws_test", "action": "turn", "prompt_bytes": len(prompt)}
	wantRequest := map[string]any{
		"method": "tools/call",
		"params": map[string]any{"name": "caveman_turn", "arguments": wantArgs},
	}
	if !reflect.DeepEqual(raw["request"], wantRequest) || !reflect.DeepEqual(raw["arguments"], wantArgs) {
		t.Fatalf("prior caveman request was not replaced: %#v", raw)
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), prompt) {
		t.Fatalf("prior caveman request leaked prompt: %s", encoded)
	}
}

func TestCavemanLocalSuggestionObservationRedactsNestedCommand(t *testing.T) {
	const command = "private-caveman-command-🔒"
	args := map[string]any{"workspace_id": "ws_test", "command": command}
	oldEnvelope := map[string]any{"name": "caveman_local_suggest", "arguments": args, "debug": command}
	oldRequest := map[string]any{"jsonrpc": "2.0", "id": "call_3", "method": "tools/call", "params": oldEnvelope, "previous_request": map[string]any{"command": command}}
	ctx := WithCallDetails(context.Background(), "tools/call", oldEnvelope)
	ctx = WithCallRequest(ctx, oldRequest)
	raw := callRaw(ctx, "http", "caveman_local_suggest", args)
	wantArgs := map[string]any{"workspace_id": "ws_test", "command_bytes": len([]byte(command))}
	wantEnvelope := map[string]any{"name": "caveman_local_suggest", "arguments": wantArgs}
	wantRequest := map[string]any{"jsonrpc": "2.0", "id": "call_3", "method": "tools/call", "params": wantEnvelope}
	for key, want := range map[string]any{"arguments": wantArgs, "params": wantEnvelope, "request": wantRequest} {
		if !reflect.DeepEqual(raw[key], want) {
			t.Fatalf("%s = %#v, want %#v", key, raw[key], want)
		}
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), command) || strings.Contains(string(encoded), `"command"`) || strings.Contains(string(encoded), "debug") {
		t.Fatalf("raw command leaked: %s", encoded)
	}
	if args["command"] != command || oldEnvelope["debug"] != command || oldRequest["previous_request"].(map[string]any)["command"] != command {
		t.Fatal("input mutated")
	}
}

func TestCavemanLocalSuggestionObservationRebuildsMalformedRequest(t *testing.T) {
	const command = "hidden-command"
	args := map[string]any{"workspace_id": "ws_test", "command": command}
	ctx := WithCallRequest(context.Background(), map[string]any{"method": "tools/call", "params": []any{command}, "debug": command})
	raw := callRaw(ctx, "tunnel", "caveman_local_suggest", args)
	wantArgs := map[string]any{"workspace_id": "ws_test", "command_bytes": len(command)}
	wantRequest := map[string]any{"method": "tools/call", "params": map[string]any{"name": "caveman_local_suggest", "arguments": wantArgs}}
	if !reflect.DeepEqual(raw["arguments"], wantArgs) || !reflect.DeepEqual(raw["request"], wantRequest) {
		t.Fatalf("unsanitized request: %#v", raw)
	}
	encoded, _ := json.Marshal(raw)
	if strings.Contains(string(encoded), command) {
		t.Fatalf("command leaked: %s", encoded)
	}
}
