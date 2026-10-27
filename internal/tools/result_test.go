package tools

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestCompactJSONResultStructuredOnly(t *testing.T) {
	value := map[string]any{"ok": true, "nested": []string{"one", "two"}}
	result := CompactJSONResult(value)
	if result.IsError || result.ResultType != "complete" || len(result.Content) != 0 {
		t.Fatalf("unexpected compact result: %#v", result)
	}
	if !reflect.DeepEqual(result.StructuredContent, value) {
		t.Fatalf("structured payload changed: %#v", result.StructuredContent)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if string(wire["content"]) != "[]" || len(wire["structuredContent"]) == 0 {
		t.Fatalf("expected empty content and structured payload: %s", data)
	}
	if strings.Contains(string(data), "\"text\"") {
		t.Fatalf("compact result duplicates text: %s", data)
	}
}

func TestCompactJSONResultSizeGuard(t *testing.T) {
	for _, size := range []int{maxToolResultBytes / 2, maxToolResultBytes} {
		result := CompactJSONResult(map[string]string{"payload": strings.Repeat("x", size)})
		if size == maxToolResultBytes {
			if result.StructuredContent != nil || len(result.Content) != 1 || result.Meta["outputLimit"] == nil {
				t.Fatalf("oversized compact result not bounded: %#v", result)
			}
		} else if result.StructuredContent == nil || len(result.Content) != 0 {
			t.Fatalf("compact result omitted payload prematurely: %#v", result)
		}
		data, err := json.Marshal(result)
		if err != nil || len(data) > maxToolResultBytes {
			t.Fatalf("result exceeds bound: bytes=%d err=%v", len(data), err)
		}
	}
}

func TestCompactJSONResultEncodingFailure(t *testing.T) {
	result := CompactJSONResult(map[string]any{"invalid": make(chan int)})
	if !result.IsError || len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, "encode tool result") {
		t.Fatalf("expected encoding error: %#v", result)
	}
}

func TestJSONResultLegacyContentRetained(t *testing.T) {
	result := JSONResult(map[string]string{"value": "legacy"})
	if len(result.Content) != 1 || !strings.Contains(result.Content[0].Text, "legacy") || result.StructuredContent == nil {
		t.Fatalf("legacy text and structured content missing: %#v", result)
	}
}
