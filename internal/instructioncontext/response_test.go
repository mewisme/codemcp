package instructioncontext

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/rules"
)

func TestInstructionResponseLazyRulesRedactsAllBodiesAndPreservesMetadata(t *testing.T) {
	baseline := responseFixture(t)
	secretRule := "UNIQUE_LONG_RULE_BODY_" + strings.Repeat("sensitive-directive-", 512)
	baseline.Rules[0].Content = secretRule
	if err := ApplyFormattedInstructionsLimit(&baseline, 100_000); err != nil {
		t.Fatal(err)
	}
	originalJSON, err := json.Marshal(baseline.Rules)
	if err != nil {
		t.Fatal(err)
	}
	lazy := responseFixture(t)
	lazy.Rules[0].Content = secretRule
	if err := ApplyFormattedInstructionsLimit(&lazy, 100_000); err != nil {
		t.Fatal(err)
	}
	if err := ApplyResponseMode(&lazy, ResponseLazyRules, nil); err != nil {
		t.Fatal(err)
	}
	encoded := string(mustJSON(t, lazy))
	if strings.Contains(encoded, secretRule) || strings.Contains(encoded, "UNIQUE_LONG_RULE_BODY_") || strings.Contains(encoded, "sensitive-directive-") {
		t.Fatal("lazy response leaked original rule content in serialized output")
	}
	if lazy.Manifest == nil || lazy.ResponseMode != ResponseLazyRules || lazy.Manifest.Revision != instructionRevision(baseline.InstructionsText) || lazy.Manifest.Bytes != baseline.InstructionBytes || lazy.Manifest.RulesRevision != instructionRevision(string(originalJSON)) {
		t.Fatal("lazy manifest did not retain canonical revisions")
	}
	if lazy.InstructionBytes != len(lazy.InstructionsText) || lazy.InstructionBytes >= baseline.InstructionBytes || !strings.Contains(lazy.InstructionsText, LazyRulesReminder) {
		t.Fatal("lazy instructions are not compact or did not require rule loading")
	}
	if strings.Contains(lazy.InstructionsText, "WARNING: Always-on rules were omitted") {
		t.Fatal("lazy reminder contradicted by earlier omission warning")
	}
	if len(lazy.Manifest.RuleMetadata) != len(baseline.Rules) || len(lazy.Manifest.RuleSpans) != 0 || len(lazy.Manifest.RuleContents) != 0 {
		t.Fatal("lazy manifest contains rule content or lacks rule metadata")
	}
	for index, original := range baseline.Rules {
		meta := lazy.Manifest.RuleMetadata[index]
		if meta.Index != index || meta.Path != original.Path || meta.Source != original.Source || !meta.Required || meta.Revision != instructionRevision(original.Content) || meta.Bytes != len(original.Content) {
			t.Fatalf("rule %d metadata differs from original: %#v", index, meta)
		}
		if lazy.Rules[index].Content != "" {
			t.Fatal("lazy structured rule contains a body")
		}
	}
	for _, block := range selectedInstructionBlocks(baseline) {
		if block.title != "Always-on rules" && !strings.Contains(lazy.InstructionsText, formatBlock(block.title, block.content)) {
			t.Fatalf("lazy mode lost non-rule block %q", block.title)
		}
	}
	for _, block := range lazy.Manifest.Blocks {
		if block.Content != "" || block.Unchanged || (block.Title != "Always-on rules" && !block.Structured) {
			t.Fatalf("unexpected block content or reconstruction marker: %#v", block)
		}
	}
	if _, err := ReconstructInstructions(*lazy.Manifest, nil, baseline); err == nil {
		t.Fatal("lazy manifest incorrectly claimed a local roundtrip")
	}
	before := mustJSON(t, lazy)
	if err := RestoreResponse(&lazy, nil); err == nil || !reflect.DeepEqual(before, mustJSON(t, lazy)) {
		t.Fatal("lazy restore without fetch must fail without mutation")
	}
}

func TestInstructionResponseLazyRulesHashesCompleteUnrenderedRules(t *testing.T) {
	value := responseFixture(t)
	value.Rules[0].Content = strings.Repeat("long hidden rule ", 2000)
	required := canonicalInstructionBlockSubset(instructionBlocks(value), map[string]bool{
		"Agent workflow": true, "Tool profile": true, "Environment": true, "Quick pointers": true,
	})
	_, minimum := renderInstructionBlocks(withOmittedRulesPointer(required))
	if err := ApplyFormattedInstructionsLimit(&value, minimum); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(value.InstructionsText, "long hidden rule") {
		t.Fatal("fixture failed to omit rule block")
	}
	changed := value
	changed.Rules = append([]rules.Rule(nil), value.Rules...)
	changed.Rules[0].Content = strings.Repeat("changed hidden rule ", 2000)
	if err := ApplyResponseMode(&value, ResponseLazyRules, nil); err != nil {
		t.Fatal(err)
	}
	if err := ApplyResponseMode(&changed, ResponseLazyRules, nil); err != nil {
		t.Fatal(err)
	}
	if value.Manifest.Revision != changed.Manifest.Revision || value.Manifest.RulesRevision == changed.Manifest.RulesRevision || value.Manifest.RuleMetadata[0].Revision == changed.Manifest.RuleMetadata[0].Revision {
		t.Fatal("complete rule corpus revisions did not reflect hidden rule changes")
	}
	if strings.Contains(string(mustJSON(t, value)), "long hidden rule") || strings.Contains(string(mustJSON(t, changed)), "changed hidden rule") {
		t.Fatal("budget-omitted rule leaked in lazy response")
	}
	if !strings.Contains(value.InstructionsText, LazyRulesReminder) || strings.Contains(value.InstructionsText, "Read instruction_context.rules in full mode") {
		t.Fatal("omitted rule lacks a valid lazy retrieval instruction")
	}
}

func responseFixture(t *testing.T) InstructionContext {
	t.Helper()
	value := InstructionContext{
		WorkspaceID:   "ws_test",
		ToolProfile:   ToolProfile{Name: "full", Count: 3},
		ProjectMemory: ProjectMemoryBundle{Sections: []Section{{Kind: SectionProject, Path: "AGENTS.md", Content: "build safely"}}},
		Rules: []rules.Rule{
			{Path: ".cm/rules/a.md", Source: ".cm", Content: "first rule\n\n### not a header\nsecond line"},
			{Path: ".cm/rules/b.md", Source: ".cm", Content: "second rule"},
			{Path: ".cm/rules/c.md", Content: "  spaced🙂\r\nrule  "},
			{Path: ".cm/rules/empty.md", Content: "  \n\t"},
		},
	}
	if err := ApplyFormattedInstructionsLimit(&value, 100_000); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestInstructionResponseManifestRoundTripAndLegacyDefault(t *testing.T) {
	baseline := responseFixture(t)
	for _, mode := range []ResponseMode{"", ResponseFull} {
		legacy := responseFixture(t)
		if err := ApplyResponseMode(&legacy, mode, map[string]string{"Always-on rules": "irrelevant"}); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(legacy, baseline) {
			t.Fatalf("full response mode %q changed the legacy response", mode)
		}
	}
	optimized := responseFixture(t)
	if err := ApplyResponseMode(&optimized, ResponseManifest, nil); err != nil {
		t.Fatal(err)
	}
	if optimized.InstructionsText != "" || optimized.Manifest == nil || optimized.Manifest.Bytes != len(baseline.InstructionsText) {
		t.Fatalf("manifest response not optimized: %#v", optimized.Manifest)
	}
	for _, rule := range optimized.Rules {
		if rule.Content != "" {
			t.Fatal("manifest repeated complete rule body in structured fields")
		}
	}
	for _, block := range optimized.Manifest.Blocks {
		if block.Title != "Always-on rules" && (!block.Structured || block.Content != "") {
			t.Fatalf("structured manifest duplicated canonical block: %#v", block)
		}
	}
	if len(optimized.Manifest.RuleContents) != 2 || len(optimized.Manifest.RuleSpans) != 2 {
		t.Fatalf("manifest omitted noncanonical or canonical rules: %#v", optimized.Manifest)
	}
	if len(mustJSON(t, optimized)) >= len(mustJSON(t, baseline)) {
		t.Fatal("manifest did not reduce serialized context size")
	}
	if _, err := ReconstructInstructions(*optimized.Manifest, nil); err == nil {
		t.Fatal("structured-only manifest unexpectedly reconstructed without source")
	}
	if got, err := ReconstructInstructions(*optimized.Manifest, nil, baseline); err != nil || got != baseline.InstructionsText {
		t.Fatalf("structured reconstruction mismatch: %v", err)
	}
	var decoded InstructionContext
	if err := json.Unmarshal(mustJSON(t, optimized), &decoded); err != nil {
		t.Fatal(err)
	}
	if err := RestoreResponse(&decoded, nil); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded, baseline) {
		t.Fatalf("manifest failed lossless roundtrip: original=%#v restored=%#v", baseline, decoded)
	}
}

func TestInstructionResponseDeltaKnownRevisionsAndFallback(t *testing.T) {
	baseline := responseFixture(t)
	known, cache := make(map[string]string), make(map[string]string)
	for _, block := range selectedInstructionBlocks(baseline) {
		content := formatBlock(block.title, block.content)
		known[block.title] = instructionRevision(content)
		cache[block.title] = content
	}
	delta := responseFixture(t)
	if err := ApplyResponseMode(&delta, ResponseDelta, known); err != nil {
		t.Fatal(err)
	}
	for _, block := range delta.Manifest.Blocks {
		if !block.Unchanged || block.Structured || block.Content != "" {
			t.Fatalf("matching revision resent block: %#v", block)
		}
	}
	if _, err := ReconstructInstructions(*delta.Manifest, nil); err == nil {
		t.Fatal("missing cached blocks must fail closed")
	}
	if err := RestoreResponse(&delta, nil); err == nil {
		t.Fatal("restore accepted unverified known revisions without cached content")
	}
	if err := RestoreResponse(&delta, cache); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(delta, baseline) {
		t.Fatal("delta roundtrip differs from full context")
	}
	changed := responseFixture(t)
	changed.Rules[1].Content = "changed rule"
	if err := ApplyFormattedInstructionsLimit(&changed, 100_000); err != nil {
		t.Fatal(err)
	}
	fullChanged := changed.InstructionsText
	if err := ApplyResponseMode(&changed, ResponseDelta, known); err != nil {
		t.Fatal(err)
	}
	for _, block := range changed.Manifest.Blocks {
		if block.Title == "Always-on rules" && (block.Unchanged || !strings.Contains(block.Content, "changed rule")) {
			t.Fatal("stale block revision suppressed changed rule")
		}
	}
	if restored, err := ReconstructInstructions(*changed.Manifest, cache, withOriginalRules(changed, baseline)); err == nil || restored == fullChanged {
		t.Fatal("reconstruction with stale structured rules unexpectedly accepted")
	}
	if err := RestoreResponse(&changed, cache); err != nil {
		t.Fatal(err)
	}
	if changed.InstructionsText != fullChanged || changed.Rules[1].Content != "changed rule" {
		t.Fatal("delta did not restore changed rule")
	}
}

func withOriginalRules(changed, original InstructionContext) InstructionContext {
	changed.Rules = original.Rules
	return changed
}

func TestInstructionResponseRejectsInvalidModeAndTampering(t *testing.T) {
	value := responseFixture(t)
	if err := ApplyResponseMode(&value, ResponseMode("invalid"), nil); err == nil {
		t.Fatal("invalid response mode was accepted")
	}
	if err := ApplyResponseMode(&value, ResponseManifest, nil); err != nil {
		t.Fatal(err)
	}
	if err := ApplyResponseMode(&value, ResponseDelta, nil); err == nil {
		t.Fatal("double optimization should fail")
	}
	if err := ApplyResponseMode(&value, ResponseFull, nil); err == nil {
		t.Fatal("optimized response unexpectedly accepted full-mode reuse")
	}
	testCases := []struct {
		name   string
		change func(*InstructionContext)
	}{
		{"block corruption", func(v *InstructionContext) { v.Manifest.Blocks[0].Revision = instructionRevision("forged") }},
		{"truncated blocks", func(v *InstructionContext) { v.Manifest.Blocks = v.Manifest.Blocks[1:] }},
		{"incorrect span", func(v *InstructionContext) { v.Manifest.RuleSpans[0].Offset++ }},
		{"missing rules", func(v *InstructionContext) { v.Manifest.RuleSpans = v.Manifest.RuleSpans[1:] }},
		{"duplicated rules", func(v *InstructionContext) {
			v.Manifest.RuleContents = append(v.Manifest.RuleContents, v.Manifest.RuleContents[0])
		}},
		{"unverified rules", func(v *InstructionContext) { v.Manifest.RuleRevisions[0] = instructionRevision("forged") }},
		{"invalid mode", func(v *InstructionContext) { v.ResponseMode = ResponseFull }},
		{"structured tampering", func(v *InstructionContext) { v.ToolProfile.Name = "forged" }},
		{"mixed block sources", func(v *InstructionContext) { v.Manifest.Blocks[0].Unchanged = true }},
		{"budget tampering", func(v *InstructionContext) { v.InstructionBudget[0].Included = false }},
	}
	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			copyValue := responseFixture(t)
			if err := ApplyResponseMode(&copyValue, ResponseManifest, nil); err != nil {
				t.Fatal(err)
			}
			encoded := mustJSON(t, copyValue)
			var candidate InstructionContext
			if err := json.Unmarshal(encoded, &candidate); err != nil {
				t.Fatal(err)
			}
			tc.change(&candidate)
			before := mustJSON(t, candidate)
			if err := RestoreResponse(&candidate, nil); err == nil {
				t.Fatal("corrupt manifest restored successfully")
			}
			if !reflect.DeepEqual(before, mustJSON(t, candidate)) {
				t.Fatal("failed restore changed the response")
			}
		})
	}
}

func TestInstructionResponseRejectsMalformedKnownRevisions(t *testing.T) {
	value := responseFixture(t)
	if err := ApplyResponseMode(&value, ResponseDelta, map[string]string{"Always-on rules": "not-a-sha"}); err == nil {
		t.Fatal("malformed known revision accepted")
	}
	if value.Manifest != nil || value.InstructionsText == "" {
		t.Fatal("invalid known revision partially optimized context")
	}
	if err := ApplyResponseMode(&value, ResponseDelta, map[string]string{"unknown old block": "invalid"}); err == nil {
		t.Fatal("unknown malformed known revision was never checked")
	}
	if err := ApplyResponseMode(&value, ResponseDelta, map[string]string{"old optional block": instructionRevision("old")}); err != nil {
		t.Fatalf("valid old optional block revision should not block an updated budget: %v", err)
	}
}

func TestInstructionResponseOmittedRulesStillRoundTrip(t *testing.T) {
	baseline := responseFixture(t)
	baseline.Rules[0].Content = strings.Repeat("strict invariant\n", 2000)
	required := canonicalInstructionBlockSubset(instructionBlocks(baseline), map[string]bool{
		"Agent workflow": true, "Tool profile": true, "Environment": true, "Quick pointers": true,
	})
	_, minimum := renderInstructionBlocks(withOmittedRulesPointer(required))
	if err := ApplyFormattedInstructionsLimit(&baseline, minimum); err != nil {
		t.Fatal(err)
	}
	if !baseline.InstructionTruncated || !strings.Contains(baseline.InstructionsText, "WARNING: Always-on rules were omitted") || strings.Contains(baseline.InstructionsText, "strict invariant") {
		t.Fatal("omission was silent or rules unexpectedly rendered")
	}
	for _, budget := range baseline.InstructionBudget {
		if budget.Title == "Always-on rules" && (budget.Included || !budget.Truncated) {
			t.Fatal("omitted rule block metadata does not report omission")
		}
	}
	for _, mode := range []ResponseMode{ResponseManifest, ResponseDelta} {
		optimized := baseline
		if err := ApplyResponseMode(&optimized, mode, nil); err != nil {
			t.Fatal(err)
		}
		if err := RestoreResponse(&optimized, nil); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(optimized, baseline) {
			t.Fatalf("%s omitted rules lost in round-trip", mode)
		}
	}
}

func mustJSON(t *testing.T, value InstructionContext) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}
