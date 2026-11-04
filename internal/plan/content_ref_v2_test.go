package plan

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

func referencedPlanFixture() []byte {
	return []byte(`---
schema_version: 2
name: historical-refs
content_ref: plan-history
worktree: main
execution:
  mode: phase_by_phase
phases:
  - id: "1"
    content_ref: phase-owner
    status: pending
    tasks:
      - id: "1.1"
        content_ref: work-owner
        status: pending
acceptance:
  - id: A1
    content_ref: gate-owner
    status: pending
---

# Historical refs {#plan-history}

Check owner permissions.

## Owner phase {#phase-owner}

Validate owner tokens.

## Check owner {#work-owner}

Owner token is signed.

## Verify owner {#gate-owner}

Final approval.
`)
}

func TestHistoricalContentReferencesConvertToIDHeadings(t *testing.T) {
	originalBytes := referencedPlanFixture()
	original, err := ParseVersioned(originalBytes)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(originalBytes)
	if original.ContentID() != "sha256:"+hex.EncodeToString(sum[:]) || !bytes.Equal(original.Render(), originalBytes) {
		t.Fatal("historical input lost exact CAS revision")
	}
	converted, changed, err := UpgradeToCanonical(originalBytes, "historical-refs", MainWorktreeID)
	if err != nil || !changed {
		t.Fatalf("historical ID upgrade: changed=%t err=%v", changed, err)
	}
	rendered := string(converted.Render())
	for _, want := range []string{"title: Historical refs", "title: Owner phase", "title: Check owner", "## Phase 1: Owner phase", "### Task 1.1: Check owner", "### Acceptance A1: Verify owner", "Owner token is signed."} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("historical content missing: %q", want)
		}
	}
	if strings.Contains(rendered, "content_ref:") {
		t.Fatal("obsolete content references remained in canonical YAML")
	}
	again, changed, err := UpgradeToCanonical(converted.Render(), "historical-refs", MainWorktreeID)
	if err != nil || changed || !bytes.Equal(again.Render(), converted.Render()) {
		t.Fatalf("canonical conversion not idempotent: changed=%t err=%v", changed, err)
	}
}

func TestCanonicalHeadingsRejectUnboundOrDuplicateIDs(t *testing.T) {
	tree, markdown := canonicalFixture()
	for title, mutated := range map[string]string{
		"unbound task": strings.Replace(markdown, "Task 1.1: Check owner", "Task 1.42: Check owner", 1),
		"duplicate":    strings.Replace(markdown, "### Task 1.3: Verify renderer", "### Task 1.1: Check owner", 1),
		"wrong title":  strings.Replace(markdown, "Phase 2: Implement", "Phase 2: Other title", 1),
		"checkbox":     strings.Replace(markdown, "Task specific details.", "- [x] Task specific details.", 1),
	} {
		t.Run(title, func(t *testing.T) {
			if _, err := NewVersionedV2(tree, mutated); err == nil {
				t.Fatal("malformed ID-backed Markdown was accepted")
			}
		})
	}
}

func TestHistoricalYAMLBytesRemainCASAuthoritativeUntilReconcile(t *testing.T) {
	originalBytes := []byte(v2YAMLFixture())
	original, err := ParseVersioned(originalBytes)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(originalBytes)
	if original.ContentID() != "sha256:"+hex.EncodeToString(sum[:]) || !bytes.Equal(original.Render(), originalBytes) {
		t.Fatal("source CAS bytes were implicitly changed")
	}
	canonical, err := ParseV2CanonicalDocument(originalBytes, "", "")
	if err != nil {
		t.Fatal(err)
	}
	rendered := canonical.Render()
	if bytes.Equal(rendered, originalBytes) || bytes.Contains(rendered, []byte("content_ref:")) {
		t.Fatal("conversion did not produce canonical ID-based YAML")
	}
	for _, want := range []string{"Check authorized transport and recovery.", "Stale runs never mutate active operations."} {
		if !bytes.Contains(rendered, []byte(want)) {
			t.Fatalf("historical semantic detail %q lost", want)
		}
	}
}
