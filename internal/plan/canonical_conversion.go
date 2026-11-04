package plan

import (
	"fmt"
	"strings"
)

// prepareCanonicalPlan makes the persisted representation independent of
// author-supplied content references. Existing reference-based Markdown is
// promoted once; subsequent writes use stable structural IDs only.
func prepareCanonicalPlan(tree PlanTree, markdown string) (PlanTree, string, []V2DetailSection, error) {
	tree.Phases = append([]TreePhase(nil), tree.Phases...)
	tree.Acceptance = append([]TreeAcceptance(nil), tree.Acceptance...)
	for i := range tree.Phases {
		phase := &tree.Phases[i]
		phase.Tasks = append([]TreeTask(nil), phase.Tasks...)
		phase.Acceptance = append([]TreeAcceptance(nil), phase.Acceptance...)
		for j := range phase.Tasks {
			if phase.Tasks[j].Status == "" {
				phase.Tasks[j].Status = TaskPending
			}
		}
		for j := range phase.Acceptance {
			if phase.Acceptance[j].Status == "" {
				phase.Acceptance[j].Status = TaskPending
			}
		}
	}
	for i := range tree.Acceptance {
		if tree.Acceptance[i].Status == "" {
			tree.Acceptance[i].Status = TaskPending
		}
	}
	isCanonical := len(tree.Phases) > 0 &&
		strings.Contains(markdown, "## Phase "+tree.Phases[0].ID+": "+tree.Phases[0].Title)
	if !isCanonical {
		converted, err := convertDetailsToCanonical(tree, markdown)
		if err != nil {
			return PlanTree{}, "", nil, err
		}
		markdown = converted
	}
	sections, overview, err := ParseCanonicalDetails(tree, markdown)
	if err != nil {
		return PlanTree{}, "", nil, err
	}
	if tree.Overview != "" && tree.Overview != overview {
		return PlanTree{}, "", nil, validationError(ErrorInvalidFormat, "overview", 0, "YAML overview differs from Markdown overview")
	}
	tree.Overview = overview
	tree.ContentRef = ""
	for i := range tree.Phases {
		phase := &tree.Phases[i]
		phase.ContentRef = ""
		for j := range phase.Tasks {
			phase.Tasks[j].ContentRef = ""
			phase.Tasks[j].DetailsRef = ""
		}
		for j := range phase.Acceptance {
			phase.Acceptance[j].ContentRef = ""
		}
	}
	for i := range tree.Acceptance {
		tree.Acceptance[i].ContentRef = ""
	}
	if err := tree.Validate(); err != nil {
		return PlanTree{}, "", nil, err
	}
	return tree, markdown, sections, nil
}

func convertDetailsToCanonical(tree PlanTree, markdown string) (string, error) {
	legacySections, err := ParseV2MarkdownDetails(tree, markdown)
	if err != nil {
		return "", err
	}
	byRef := make(map[string]V2DetailSection, len(legacySections))
	for _, section := range legacySections {
		if _, exists := byRef[section.Ref]; exists {
			return "", validationError(ErrorInvalidHeading, "details", 0, "duplicate legacy Markdown reference")
		}
		byRef[section.Ref] = section
	}
	used := make(map[string]bool)
	body := func(ref, fallback string) string {
		if ref == "" {
			return strings.TrimSpace(fallback)
		}
		section, found := byRef[ref]
		if !found {
			return strings.TrimSpace(fallback)
		}
		used[ref] = true
		return strings.TrimSpace(v2SectionBody(section.Content))
	}
	var out strings.Builder
	add := func(level int, heading, content string) {
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString(strings.Repeat("#", level))
		out.WriteByte(' ')
		out.WriteString(escapeContentHeadingTitle(heading))
		if text := strings.TrimSpace(content); text != "" {
			out.WriteString("\n\n")
			out.WriteString(demoteCanonicalHeadingLevels(text))
		}
	}
	overview := strings.TrimSpace(tree.Overview)
	if overview == "" {
		overview = body(tree.ContentRef, "")
	}
	if overview == "" {
		for _, section := range legacySections {
			if section.Heading == tree.Title {
				overview = strings.TrimSpace(v2SectionBody(section.Content))
				used[section.Ref] = true
				break
			}
		}
	}
	if overview == "" {
		return "", validationError(ErrorInvalidFormat, "overview", 0, "plan overview is required")
	}
	add(1, tree.Title, overview)
	if tree.ContentRef != "" {
		used[tree.ContentRef] = true
	}
	for _, phase := range tree.Phases {
		add(2, "Phase "+phase.ID+": "+phase.Title, body(phase.ContentRef, ""))
		for _, task := range phase.Tasks {
			ref := task.ContentRef
			if ref == "" {
				ref = task.DetailsRef
			}
			add(3, "Task "+task.ID+": "+task.Title, body(ref, ""))
		}
		for _, gate := range phase.Acceptance {
			add(3, "Acceptance "+gate.ID+": "+gate.Title, body(gate.ContentRef, ""))
		}
	}
	add(2, "Final Acceptance", "")
	for _, gate := range tree.Acceptance {
		add(3, "Acceptance "+gate.ID+": "+gate.Title, body(gate.ContentRef, ""))
	}
	// Preserve every unclaimed semantic section, rather than silently dropping
	// information when converting older free-form documents.
	for _, section := range legacySections {
		if used[section.Ref] {
			continue
		}
		add(2, "Additional details: "+section.Heading, v2SectionBody(section.Content))
	}
	if out.Len() > MaxPlanContentBytes {
		return "", validationError(ErrorTooLarge, "details", 0, fmt.Sprintf("converted Markdown exceeds %d bytes", MaxPlanContentBytes))
	}
	return out.String(), nil
}

func demoteCanonicalHeadingLevels(value string) string {
	lines := strings.Split(value, "\n")
	inFence := false
	fenceMarker := byte(0)
	for i, line := range lines {
		trim := strings.TrimLeft(line, " ")
		if strings.HasPrefix(trim, "```") || strings.HasPrefix(trim, "~~~") {
			marker := trim[0]
			if !inFence {
				inFence, fenceMarker = true, marker
			} else if marker == fenceMarker {
				inFence = false
			}
			continue
		}
		if inFence || !strings.HasPrefix(trim, "#") {
			continue
		}
		count := 0
		for count < len(trim) && trim[count] == '#' {
			count++
		}
		if count == 0 || count > 6 || count == len(trim) || trim[count] != ' ' {
			continue
		}
		lines[i] = "#### " + strings.TrimSpace(trim[count:])
	}
	return strings.Join(lines, "\n")
}
