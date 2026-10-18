package plan

import (
	"bytes"
	"strings"
	"testing"
)

func TestVersionedFormatIsolationAcrossMarkdownFences(t *testing.T) {
	legacy := testWorkspacePlanDocument(t, false)
	v2 := testVersionedPlanData(t, "transport-isolation", MainWorktreeID, false)
	for _, test := range []struct {
		name    string
		data    []byte
		version int
	}{
		{"legacy", legacy, 1},
		{"tree", v2, V2SchemaVersion},
	} {
		t.Run(test.name, func(t *testing.T) {
			before := bytes.Clone(test.data)
			parsed, err := ParseVersioned(test.data)
			if err != nil {
				t.Fatal(err)
			}
			if parsed.SchemaVersion() != test.version || !bytes.Equal(parsed.Render(), before) || !bytes.Equal(test.data, before) {
				t.Fatalf("versioned adapter rewrote source or crossed parser boundary: version=%d", parsed.SchemaVersion())
			}
		})
	}
	if _, err := ParseVersioned([]byte("---\nschema_version: 2\n---\n\n# Markdown-only legacy body")); err == nil {
		t.Fatal("malformed V2 frontmatter fell back to V1")
	}
	if _, err := ParseVersioned([]byte("---\nschema_version: 999\n---\n\n# Implementation order")); err == nil {
		t.Fatal("unsupported schema fell back to legacy reader")
	}
}

func TestV2SemanticDetailsFenceCannotSmuggleExecutionChecklist(t *testing.T) {
	tree := fixturePlanTree()
	details := "## Authentication contract\n\nOwner remains authoritative.\n\n~~~markdown\n# Implementation order\n## Phase 99 - Fake work\n- [x] Fake progress\n~~~\n\n## Recovery contract\n\nThe retry remains fenced."
	created, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatalf("fenced domain example rejected: %v", err)
	}
	parsed, err := ParseV2Frontmatter(created.Render(), tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Progress != tree.DerivedV2Progress() || parsed.Tree.Phases[1].ID != tree.Phases[1].ID {
		t.Fatal("fenced example affected authoritative progress")
	}
	for _, text := range []string{"\n- [x] Fake progress\n", "\n## Phase 99 - Fake work\n", "\n# Implementation order\n"} {
		unfenced := strings.Replace(details, "~~~markdown\n", "", 1)
		unfenced = strings.Replace(unfenced, "~~~\n", "", 1)
		if !strings.Contains(unfenced, text) {
			t.Fatalf("missing expected injected syntax %q", text)
		}
		if _, err := NewV2CanonicalDocument(tree, unfenced); err == nil {
			t.Fatalf("unfenced execution syntax accepted: %q", text)
		}
	}
}
