package plan

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

func TestRootOverviewIsOnlyAuthoredPhaseFreeOverview(t *testing.T) {
	schema := v2Schema()
	if _, exists := schema.fields["overview"]; !exists {
		t.Fatal("V2 schema has no root overview")
	}
	if _, exists := schema.fields["phases"].item.fields["overview"]; exists {
		t.Fatal("V2 schema allows a nested phase overview")
	}
	tree := fixturePlanTree()
	original, err := NewV2CanonicalDocument(tree, "## Authentication contract\n\nGrant requests on the authoritative owner.\n\n## Recovery contract\n\nVerify stale state.")
	if err != nil {
		t.Fatal(err)
	}
	payload := original.Render()
	if got := strings.Count(string(payload), "\noverview:"); got != 0 {
		t.Fatalf("new canonical schema must not embed overview in YAML: %d", got)
	}
	if !strings.Contains(string(payload), tree.Overview) || !strings.Contains(string(payload), "content_ref: plan-overview") {
		t.Fatal("root Markdown overview or content reference missing")
	}
	parsed, err := ParseV2Frontmatter(payload, tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(parsed.Tree.Phases[0])
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, []byte("overview")) {
		t.Fatalf("phase leaked overview: %s", encoded)
	}
	if parsed.Tree.Overview != tree.Overview {
		t.Fatal("root overview changed")
	}
}

func TestLegacyNestedOverviewRetainsSourceHashAndMovesContextIntoDetails(t *testing.T) {
	for _, legacy := range []struct{ name, value string }{
		{"content", "    overview: |-\n      Recover stale transport safely.\n      Keep concurrent owners isolated.\n"},
		{"empty", "    overview: \"\"\n"},
	} {
		t.Run(legacy.name, func(t *testing.T) {
			original := v2YAMLFixture()
			original = strings.Replace(original, "    title: Recovery\n", "    title: Recovery\n"+legacy.value, 1)
			document, err := ParseVersioned([]byte(original))
			if err != nil {
				t.Fatal(err)
			}
			sum := sha256.Sum256([]byte(original))
			if document.ContentID() != "sha256:"+hex.EncodeToString(sum[:]) || string(document.Render()) != original {
				t.Fatal("backwards-compatible read changed original content identity")
			}
			tree, ok := document.V2Tree()
			if !ok || tree.Overview != "Check authorized transport and recovery." {
				t.Fatal("wrong root overview")
			}
			encoded, err := json.Marshal(tree.Phases[1])
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(encoded, []byte("overview")) {
				t.Fatalf("legacy field leaked into new typed phase: %s", encoded)
			}
			migrated, err := ParseV2CanonicalDocument([]byte(original), tree.Name, tree.Worktree)
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Count(string(migrated.Render()), "\noverview:"); got != 0 {
				t.Fatalf("canonical rewrite retained YAML overview fields (%d total)", got)
			}
			if legacy.name == "content" && !strings.Contains(string(migrated.Render()), "Keep concurrent owners isolated.") {
				t.Fatal("legacy semantic phase text lost")
			}
		})
	}
}

func TestVersionedUpdateRejectsDroppingLegacyPhaseContext(t *testing.T) {
	original := strings.Replace(v2YAMLFixture(), "    title: Recovery\n", "    title: Recovery\n    overview: Keep legacy recovery requirements.\n", 1)
	previous, err := ParseVersioned([]byte(original))
	if err != nil {
		t.Fatal(err)
	}
	tree, _ := previous.V2Tree()
	next, err := NewVersionedV2(tree, "## Authorization\nAuthorization is bound to the Go owner.\n\n## Recovery\nStale runs never mutate active operations.")
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(previous, next); err == nil {
		t.Fatal("lost legacy context was accepted")
	}
	preserved, err := PreserveLegacyPhaseContext(previous, next)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(previous, preserved); err != nil {
		t.Fatalf("preserved semantics rejected: %v", err)
	}
	if !bytes.Contains(preserved.Render(), []byte("Keep legacy recovery requirements.")) {
		t.Fatal("canonical update discarded legacy phase context")
	}
}
