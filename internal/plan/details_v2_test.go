package plan

import (
	"strings"
	"testing"
)

func TestV2MarkdownDetailsResolveAndReorderSemanticHeadings(t *testing.T) {
	original, err := ParseV2Frontmatter([]byte(v2YAMLFixture()), "", "")
	if err != nil {
		t.Fatalf("parse = %v", err)
	}
	authorization, ok := original.DetailByRef("authorization")
	if !ok || !strings.Contains(authorization, "Go owner") || strings.Contains(authorization, "Stale runs") {
		t.Fatalf("authorization = %q, %v", authorization, ok)
	}
	recovery, ok := original.DetailByRef("recovery")
	if !ok || !strings.Contains(recovery, "Stale runs") {
		t.Fatalf("recovery = %q, %v", recovery, ok)
	}
	detailsBefore := "## Authorization\nAuthorization is bound to the Go owner.\n\n## Recovery\nStale runs never mutate active operations."
	detailsAfter := "## Recovery\nStale runs never mutate active operations.\n\n## Authorization\nAuthorization is bound to the Go owner."
	value := strings.Replace(v2YAMLFixture(), detailsBefore, detailsAfter, 1)
	reordered, err := ParseV2Frontmatter([]byte(value), "", "")
	if err != nil {
		t.Fatalf("reordered details = %v", err)
	}
	if reordered.Progress != original.Progress ||
		reordered.Tree.Phases[0].ID != original.Tree.Phases[0].ID ||
		reordered.Tree.Phases[1].Tasks[0].ID != original.Tree.Phases[1].Tasks[0].ID {
		t.Fatal("Markdown heading order changed YAML execution tree")
	}
	for _, ref := range []string{"authorization", "recovery"} {
		before, ok1 := original.DetailByRef(ref)
		after, ok2 := reordered.DetailByRef(ref)
		if !ok1 || !ok2 || before != after {
			t.Fatalf("reference %q changed: %q / %q", ref, before, after)
		}
	}
}

func TestV2MarkdownDetailsPreserveFencedAndQuotedExamples(t *testing.T) {
	fence := strings.Repeat(string(rune(96)), 3)
	example := "# Transport integrity\n\n## Authorization\n\nAuthorized operations remain Go-owned.\n\n" +
		fence + "markdown\n# Implementation order\n## Phase 21 - Example\n- [x] Example progress\n" + fence +
		"\n\n> ## Phase 21 - Quoted example\n> - [x] Quoted completion\n\n## Recovery\n\n" +
		"Retries are fenced by owner generation.\n\n### Retry semantics\n\nUse the correct retry contract.\n\n" +
		"    ## Phase 22 - Indented code\n    - [ ] Example checklist\n"
	value := strings.Replace(v2YAMLFixture(),
		"# Transport integrity\n\n## Authorization\nAuthorization is bound to the Go owner.\n\n## Recovery\nStale runs never mutate active operations.", example, 1)
	got, err := ParseV2Frontmatter([]byte(value), "", "")
	if err != nil {
		t.Fatalf("quoted/fenced examples rejected: %v", err)
	}
	auth, ok := got.DetailByRef("authorization")
	if !ok || !strings.Contains(auth, "# Implementation order") || strings.Contains(auth, "Retries are fenced") {
		t.Fatalf("authorization section bounds = %q", auth)
	}
	recovery, ok := got.DetailByRef("recovery")
	if !ok || !strings.Contains(recovery, "### Retry semantics") {
		t.Fatalf("nested section missing = %q", recovery)
	}
	if _, found := got.DetailByRef(v2HeadingSlug("Phase 21 - Quoted example")); found {
		t.Fatal("blockquote heading incorrectly registered as a detail section")
	}
}

func TestV2MarkdownDetailsRejectDuplicatedPlanStructures(t *testing.T) {
	base := v2YAMLFixture()
	oldBody := "# Transport integrity\n\n## Authorization\nAuthorization is bound to the Go owner.\n\n## Recovery\nStale runs never mutate active operations."
	cases := map[string]string{
		"implementation heading":      "# Transport integrity\n\n# Implementation order\n\n## Authorization\nDomain contract.\n",
		"duplicate phase section":     "# Transport integrity\n\n## Phase 21 - Recovery\n\n## Authorization\nDomain contract.\n",
		"duplicate phase parentheses": "# Transport integrity\n\n## Phase 21 (Recovery)\n\n## Authorization\nDomain contract.\n",
		"duplicate task prose":        "# Transport integrity\n\n## Task 21.1 Recovery\n\n## Authorization\nDomain contract.\n",
		"task heading":                "# Transport integrity\n\n### Task 21.1 - Retry\n\n## Authorization\nDomain contract.\n",
		"duplicate phase list":        "# Transport integrity\n\n- Phase 21 - Recovery\n\n## Authorization\nDomain contract.\n",
		"duplicate task list":         "# Transport integrity\n\n- Task 21.1 - Retry\n\n## Authorization\nDomain contract.\n",
		"ordered phases":              "# Transport integrity\n\n## Ordered phases\n\n## Authorization\nDomain contract.\n",
		"checked progress":            "# Transport integrity\n\n## Authorization\n\n- [x] Domain check complete.\n",
		"pending progress":            "# Transport integrity\n\n## Authorization\n\n- [ ] Domain check pending.\n",
		"nested acceptance":           "# Transport integrity\n\n## Authorization\n\n- Rules:\n  - [x] Acceptance gate complete.\n",
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			input := strings.Replace(base, oldBody, body, 1)
			if _, err := ParseV2Frontmatter([]byte(input), "", ""); err == nil {
				t.Fatal("duplicated execution structure accepted")
			}
		})
	}
}

func TestV2MarkdownDetailsRejectMissingAndAmbiguousReferences(t *testing.T) {
	base := v2YAMLFixture()
	cases := map[string]string{
		"unknown ref":       strings.Replace(base, "details_ref: authorization", "details_ref: missing-section", 1),
		"duplicate heading": strings.Replace(base, "## Recovery", "## Authorization\n\nDuplicate.\n\n## Recovery", 1),
		"heading inside code": strings.Replace(base,
			"## Authorization\nAuthorization is bound to the Go owner.",
			"    ## Authorization\n\nOnly an indented code example.", 1),
	}
	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseV2Frontmatter([]byte(input), "", ""); err == nil {
				t.Fatal("ambiguous or dangling semantic reference accepted")
			}
		})
	}
}

func TestV2MarkdownDetailsAccentedHeadingsAndAmbiguousLookup(t *testing.T) {
	tree := fixturePlanTree()
	tree.Phases[1].Tasks[0].DetailsRef = ""
	tree.Phases[0].Tasks[0].DetailsRef = "kiem-tra-xac-thuc"
	sections, err := ParseV2MarkdownDetails(tree, "## Kiểm tra xác thực\n\nBộ điều phối xác nhận quyền truy cập.\n")
	if err != nil {
		t.Fatalf("accented semantic heading: %v", err)
	}
	if len(sections) != 1 || sections[0].Ref != "kiem-tra-xac-thuc" {
		t.Fatalf("normalized heading = %#v", sections)
	}
	tree.Phases[0].Tasks[0].DetailsRef = "authorization"
	sections, err = ParseV2MarkdownDetails(tree,
		"## Authorization\n\nCheck owner.\n\n## Notes\n\nFirst note.\n\n## Notes\n\nSecond note.\n")
	if err != nil {
		t.Fatalf("unreferenced duplicate heading: %v", err)
	}
	data := V2PlanData{DetailSections: sections}
	if _, ok := data.DetailByRef("notes"); ok {
		t.Fatal("ambiguous section lookup unexpectedly succeeded")
	}
	if section, ok := data.DetailByRef("authorization"); !ok || !strings.Contains(section, "Check owner") {
		t.Fatalf("unique detail lookup = %q, %v", section, ok)
	}
}

func TestV2MarkdownDetailsExplicitReferencesAndSetextHeadings(t *testing.T) {
	tree := fixturePlanTree()
	tree.Phases[1].Tasks[0].DetailsRef = ""
	tree.Phases[0].Tasks[0].DetailsRef = "owner-boundary"
	details := "Owner authorization {#owner-boundary}\n=====================================\n\nOwner checks are authoritative.\n\n## Recovery controls\n\nRetry uses the same owner token.\n"
	sections, err := ParseV2MarkdownDetails(tree, details)
	if err != nil {
		t.Fatalf("explicit semantic ref: %v", err)
	}
	if len(sections) != 2 || sections[0].Ref != "owner-boundary" || sections[0].Heading != "Owner authorization" {
		t.Fatalf("unexpected setext semantic headings: %#v", sections)
	}
	data := V2PlanData{DetailSections: sections}
	text, ok := data.DetailByRef("owner-boundary")
	if !ok || !strings.Contains(text, "Owner checks are authoritative.") {
		t.Fatalf("explicit anchor content = %q, %v", text, ok)
	}
}

func TestV2MarkdownDetailsAllowSubstantiveProseWithoutReferences(t *testing.T) {
	tree := fixturePlanTree()
	for index := range tree.Phases {
		for taskIndex := range tree.Phases[index].Tasks {
			tree.Phases[index].Tasks[taskIndex].DetailsRef = ""
		}
	}
	sections, err := ParseV2MarkdownDetails(tree,
		"Authorization is enforced by the Go owner. Recovery retries must reject stale targets.")
	if err != nil {
		t.Fatalf("domain prose without headings: %v", err)
	}
	if len(sections) != 0 {
		t.Fatalf("unexpected execution structure: %#v", sections)
	}
}

func TestV2MarkdownDetailsRejectEmptyOrOversizedBodies(t *testing.T) {
	tree := fixturePlanTree()
	for _, body := range []string{"", " \n\t", strings.Repeat("A", MaxPlanContentBytes+1)} {
		if _, err := ParseV2MarkdownDetails(tree, body); err == nil {
			t.Fatal("invalid details body accepted")
		}
	}
}
