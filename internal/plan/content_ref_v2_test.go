package plan

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

func TestContentReferencesOwnAllDescriptiveMaterial(t *testing.T) {
	tree := fixturePlanTree()
	document, err := NewVersionedV2(tree, "## Authentication contract\n\nAuthorization checks.\n\n## Recovery contract\n\nRecovery checks.")
	if err != nil {
		t.Fatal(err)
	}
	payload := document.Render()
	root, _, err := decodeV2YAMLDocument(payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateV2Node(root, v2ContentReadSchema(), "frontmatter", 0, new(int)); err != nil {
		t.Fatalf("canonical YAML fails content-ref-only schema: %v", err)
	}
	for _, key := range []string{"title:", "overview:", "details_ref:"} {
		if bytes.Contains(payload[:bytes.Index(payload[4:], []byte("\n---\n"))+4], []byte(key)) {
			t.Fatalf("descriptive legacy YAML field retained: %q", key)
		}
	}
	reparsed, err := ParseVersioned(payload)
	if err != nil {
		t.Fatal(err)
	}
	if document.ContentID() != reparsed.ContentID() || !bytes.Equal(payload, reparsed.Render()) {
		t.Fatal("content-only roundtrip changed byte identity")
	}
	restored, ok := reparsed.V2Tree()
	if !ok || restored.ContentRef == "" || restored.Title != tree.Title || restored.Overview != tree.Overview {
		t.Fatalf("root content references not hydrated: %#v", restored)
	}
	for _, phase := range restored.Phases {
		if phase.ContentRef == "" || phase.Title == "" {
			t.Fatalf("phase content reference not hydrated: %#v", phase)
		}
		for _, task := range phase.Tasks {
			if task.ContentRef == "" || task.Title == "" {
				t.Fatalf("task content reference not hydrated: %#v", task)
			}
		}
	}
	if restored.Acceptance[0].ContentRef == "" {
		t.Fatal("terminal acceptance content ref missing")
	}
}

func TestContentReferencesRejectUnboundAndDuplicatedMarkdown(t *testing.T) {
	canonical, err := NewV2CanonicalDocument(fixturePlanTree(), "## Authentication contract\n\nAuthorize.\n\n## Recovery contract\n\nRecover.")
	if err != nil {
		t.Fatal(err)
	}
	payload := canonical.Render()
	for name, changed := range map[string][]byte{
		"missing ref":   bytes.Replace(payload, []byte("content_ref: phase-content-1a"), []byte("content_ref: nonexistent"), 1),
		"ambiguous ref": append(append([]byte(nil), payload...), []byte("\n## Competing title {#phase-content-1a}\n")...),
		"YAML prose":    bytes.Replace(payload, []byte("content_ref: plan-overview"), []byte("title: forbidden\ncontent_ref: plan-overview"), 1),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseVersioned(changed); err == nil {
				t.Fatal("malformed content-only document accepted")
			}
		})
	}
}

func TestLegacyV2BytesRemainAuthoritativeUntilExplicitRewrite(t *testing.T) {
	legacy := []byte(v2YAMLFixture())
	original, err := ParseVersioned(legacy)
	if err != nil {
		t.Fatal(err)
	}
	sha := sha256.Sum256(legacy)
	if original.ContentID() != "sha256:"+hex.EncodeToString(sha[:]) || !bytes.Equal(original.Render(), legacy) {
		t.Fatal("legacy V2 read rewrote the original hash or bytes")
	}
	canonical, err := ParseV2CanonicalDocument(legacy, "", "")
	if err != nil {
		t.Fatal(err)
	}
	migrated := canonical.Render()
	if bytes.Equal(migrated, legacy) || !strings.Contains(string(migrated), "content_ref:") {
		t.Fatal("explicit rewrite did not promote legacy V2 content to references")
	}
	for _, value := range []string{"Check authorized transport and recovery.", "Stale runs never mutate active operations."} {
		if !strings.Contains(string(migrated), value) {
			t.Fatalf("migration discarded semantic detail %q", value)
		}
	}
}
