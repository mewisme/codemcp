package tools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/jsonschema-go/jsonschema"

	"go.mewis.me/codemcp/internal/controlguard"
)

func TestRegistryNormalizesAndValidatesToolSchemas(t *testing.T) {
	registry := NewRegistry()
	if err := registry.Register("normalized", Schema{Name: "normalized"}, func(context.Context, map[string]any) (Result, error) {
		return TextResult("ok"), nil
	}); err != nil {
		t.Fatal(err)
	}
	schema, ok := registry.Schema("normalized")
	if !ok || string(schema.InputSchema) != `{"type":"object"}` {
		t.Fatalf("normalized schema = %#v", schema)
	}
	if err := registry.Register("capability-normalized", Schema{
		Name: "capability-normalized", Capability: &CapabilityMetadata{Domain: "  Git-Operations  "},
	}, func(context.Context, map[string]any) (Result, error) {
		return TextResult("ok"), nil
	}); err != nil {
		t.Fatal(err)
	}
	capabilitySchema, ok := registry.Schema("capability-normalized")
	if !ok || capabilitySchema.Capability == nil || capabilitySchema.Capability.Domain != "git-operations" {
		t.Fatalf("normalized capability = %#v", capabilitySchema.Capability)
	}
	if err := registry.Register("approval-normalized", Schema{
		Name: "approval-normalized", Approval: &ApprovalMetadata{Inline: true},
	}, func(context.Context, map[string]any) (Result, error) {
		return TextResult("ok"), nil
	}); err != nil {
		t.Fatal(err)
	}
	approvalSchema, ok := registry.Schema("approval-normalized")
	if !ok || approvalSchema.Approval == nil || !approvalSchema.Approval.Inline {
		t.Fatalf("normalized approval = %#v", approvalSchema.Approval)
	}

	cases := map[string]Schema{
		"malformed-input": {
			Name:        "malformed-input",
			InputSchema: json.RawMessage(`{"type":"object"`),
		},
		"wrong-input-type": {
			Name:        "wrong-input-type",
			InputSchema: json.RawMessage(`{"type":"array"}`),
		},
		"unsupported-dialect": {
			Name:        "unsupported-dialect",
			InputSchema: json.RawMessage(`{"$schema":"https://json-schema.org/draft/2019-09/schema","type":"object"}`),
		},
		"external-ref": {
			Name:        "external-ref",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"value":{"$ref":"https://example.com/schema.json"}}}`),
		},
		"malformed-output": {
			Name:         "malformed-output",
			InputSchema:  json.RawMessage(`{"type":"object"}`),
			OutputSchema: json.RawMessage(`{"type":`),
		},
		"invalid-annotation": {
			Name:        "invalid-annotation",
			InputSchema: json.RawMessage(`{"type":"object"}`),
			Annotations: map[string]any{"readOnlyHint": "yes"},
		},
		"empty-capability": {
			Name:       "empty-capability",
			Capability: &CapabilityMetadata{},
		},
		"invalid-capability": {
			Name:       "invalid-capability",
			Capability: &CapabilityMetadata{Domain: "git tools"},
		},
		"reserved-capability": {
			Name:       "reserved-capability",
			Capability: &CapabilityMetadata{Domain: CapabilityDomainUnclassified},
		},
		"invalid-approval": {
			Name:     "invalid-approval",
			Approval: &ApprovalMetadata{},
		},
		"reserved-approval-input": {
			Name:        "reserved-approval-input",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"_approval":{"type":"object"}},"additionalProperties":false}`),
		},
	}
	for name, schema := range cases {
		t.Run(name, func(t *testing.T) {
			if err := registry.Register(name, schema, func(context.Context, map[string]any) (Result, error) {
				return TextResult("no"), nil
			}); err == nil {
				t.Fatal("invalid schema unexpectedly registered")
			}
			if _, ok := registry.Schema(name); ok {
				t.Fatal("invalid schema leaked into registry")
			}
		})
	}
}

func TestInlineApprovalMetadataDoesNotGrantRuntimeAuthority(t *testing.T) {
	registry := NewRegistry()
	registry.MustRegister("approval-probe", Schema{
		Name: "approval-probe", Approval: inlineApprovalMetadata(),
	}, func(ctx context.Context, _ map[string]any) (Result, error) {
		_, granted := controlguard.GrantFromContext(ctx)
		return JSONResult(map[string]any{"granted": granted}), nil
	})
	result, err := registry.Call(context.Background(), "approval-probe", map[string]any{})
	if err != nil || result.IsError {
		t.Fatalf("call result=%#v err=%v", result, err)
	}
	value, ok := result.StructuredContent.(map[string]any)
	if !ok || value["granted"] != false {
		t.Fatalf("approval metadata granted authority: %#v", result.StructuredContent)
	}
}

func TestValidateSchemaDocumentAcceptsLocalDraft202012Refs(t *testing.T) {
	raw := json.RawMessage(`{
		"$schema":"https://json-schema.org/draft/2020-12/schema",
		"type":"object",
		"$defs":{"identifier":{"type":"string","minLength":1}},
		"properties":{"id":{"$ref":"#/$defs/identifier"}},
		"required":["id"],
		"additionalProperties":false
	}`)
	if err := ValidateSchemaDocument(raw, true); err != nil {
		t.Fatal(err)
	}
	if err := ValidateSchemaDocument(json.RawMessage(`true`), false); err != nil {
		t.Fatalf("boolean output schema: %v", err)
	}
	if err := ValidateSchemaDocument(json.RawMessage(`true`), true); err == nil {
		t.Fatal("boolean input schema unexpectedly accepted")
	}
}

func TestValidateSchemaDocumentSelectsDeclaredDialect(t *testing.T) {
	for _, tc := range []struct {
		name string
		uri  string
	}{
		{name: "implicit 2020-12"},
		{name: "explicit 2020-12", uri: "https://json-schema.org/draft/2020-12/schema"},
		{name: "draft-07 HTTP", uri: "http://json-schema.org/draft-07/schema#"},
		{name: "draft-07 HTTPS", uri: "https://json-schema.org/draft-07/schema#"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Draft-07 uses an array-valued "items" for tuples; 2020-12 uses
			// "prefixItems" instead. Test each dialect with its own syntax.
			document := map[string]any{
				"type": "object",
				"properties": map[string]any{
					"values": map[string]any{"type": "array", "prefixItems": []any{map[string]any{"type": "string"}}},
				},
			}
			if tc.uri != "" {
				document["$schema"] = tc.uri
			}
			if strings.Contains(tc.name, "draft-07") {
				document["properties"] = map[string]any{
					"values": map[string]any{"type": "array", "items": []any{map[string]any{"type": "string"}}, "additionalItems": false},
				}
			}
			raw, err := json.Marshal(document)
			if err != nil {
				t.Fatal(err)
			}
			if err := ValidateSchemaDocument(raw, true); err != nil {
				t.Fatal(err)
			}
			var schema jsonschema.Schema
			if err := json.Unmarshal(raw, &schema); err != nil {
				t.Fatal(err)
			}
			resolved, err := schema.Resolve(nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := resolved.Validate(map[string]any{"values": []any{12}}); err == nil {
				t.Fatal("dialect-specific tuple constraint was not enforced")
			}
		})
	}
}

func TestValidateSchemaDocumentRejectsUnsupportedDialectAndExternalRefs(t *testing.T) {
	for _, raw := range []json.RawMessage{
		json.RawMessage(`{"$schema":"https://json-schema.org/draft/2019-09/schema","type":"object"}`),
		json.RawMessage(`{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"x":{"$ref":"https://example.test/x"}}}`),
		json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"x":{"$dynamicRef":"https://example.test/x"}}}`),
	} {
		if err := ValidateSchemaDocument(raw, true); err == nil {
			t.Fatalf("unsafe or unsupported schema accepted: %s", raw)
		}
	}
}

func TestValidateSchemaDocumentBoundsComplexity(t *testing.T) {
	tooLarge := json.RawMessage(`{"type":"object","description":"` + strings.Repeat("x", maxToolSchemaBytes) + `"}`)
	if err := ValidateSchemaDocument(tooLarge, true); err == nil {
		t.Fatal("oversized schema unexpectedly accepted")
	}

	value := any(map[string]any{"type": "object"})
	for range maxToolSchemaDepth + 1 {
		value = map[string]any{"allOf": []any{value}}
	}
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateSchemaDocument(raw, false); err == nil {
		t.Fatal("over-deep schema unexpectedly accepted")
	}
}

func TestOwnedReplacementValidatesBeforeMutation(t *testing.T) {
	registry := NewRegistry()
	handler := func(context.Context, map[string]any) (Result, error) { return TextResult("ok"), nil }
	if err := registry.ReplaceOwned("owner", map[string]Entry{
		"stable": {Schema: Schema{Name: "stable"}, Handler: handler},
	}); err != nil {
		t.Fatal(err)
	}
	if err := registry.ReplaceOwned("owner", map[string]Entry{
		"broken": {
			Schema:  Schema{Name: "broken", InputSchema: json.RawMessage(`{"type":"array"}`)},
			Handler: handler,
		},
	}); err == nil {
		t.Fatal("invalid replacement unexpectedly accepted")
	}
	if _, ok := registry.Schema("stable"); !ok {
		t.Fatal("failed replacement mutated the existing owned registry")
	}
}
