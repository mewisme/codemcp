package plan

import (
	"fmt"
	"strings"
)

func escapeContentHeadingTitle(title string) string {
	var value strings.Builder
	for _, part := range title {
		switch part {
		case '\\', '`', '*', '_', '[', ']', '{', '}', '<', '>', '!', '#', '|', '~':
			value.WriteByte('\\')
		}
		value.WriteRune(part)
	}
	return value.String()
}

// PromoteV2ContentReferences moves descriptive plan, phase, task and acceptance
// labels from a legacy V2 YAML tree into uniquely addressable Markdown sections.
func PromoteV2ContentReferences(source VersionedDocument) (PlanTree, string, error) {
	if source.SchemaVersion() != V2SchemaVersion {
		return PlanTree{}, "", validationError(ErrorInvalidFormat, "schema_version", 0, "V2 plan required")
	}
	parsed, err := ParseV2Frontmatter(source.Render(), "", "")
	if err != nil {
		return PlanTree{}, "", err
	}
	tree := parsed.Tree
	allBound := tree.ContentRef != ""
	for _, phase := range tree.Phases {
		allBound = allBound && phase.ContentRef != ""
		for _, task := range phase.Tasks {
			allBound = allBound && task.ContentRef != ""
		}
		for _, gate := range phase.Acceptance {
			allBound = allBound && gate.ContentRef != ""
		}
	}
	for _, gate := range tree.Acceptance {
		allBound = allBound && gate.ContentRef != ""
	}
	if allBound && !parsed.HasLegacyPhaseOverview {
		return tree, parsed.Details, nil
	}

	used := make(map[string]bool, len(parsed.DetailSections)+len(tree.Phases)*8)
	for _, section := range parsed.DetailSections {
		used[section.Ref] = true
	}
	unique := func(prefix, identity string) string {
		ref := v2HeadingSlug(prefix + "-" + identity)
		if ref == "" {
			ref = prefix
		}
		if !used[ref] {
			used[ref] = true
			return ref
		}
		for n := 2; ; n++ {
			alternative := fmt.Sprintf("%s-%d", ref, n)
			if !used[alternative] {
				used[alternative] = true
				return alternative
			}
		}
	}
	var sections []string
	add := func(level int, ref, label, description string) {
		if strings.TrimSpace(label) == "" {
			label = "Requirements"
		}
		if level < 2 || level > 6 {
			level = 2
		}
		text := strings.Repeat("#", level) + " " + escapeContentHeadingTitle(label) + " {#" + ref + "}"
		if description != "" {
			text += "\n\n" + description
		}
		sections = append(sections, text)
	}
	if tree.ContentRef == "" {
		tree.ContentRef = unique("plan", tree.Name)
		add(2, tree.ContentRef, tree.Title, tree.Overview)
	}
	legacyRaw, originalDetails, err := decodeV2YAMLDocument(source.Render())
	if err != nil {
		return PlanTree{}, "", err
	}
	var sourceHeader v2Header
	if err := legacyRaw.Decode(&sourceHeader); err != nil {
		return PlanTree{}, "", err
	}
	for i := range tree.Phases {
		phase := &tree.Phases[i]
		if phase.ContentRef == "" {
			phase.ContentRef = unique("phase", phase.ID)
			description := ""
			if i < len(sourceHeader.Phases) && sourceHeader.Phases[i].LegacyOverview != nil {
				description = "**Context for " + phase.Title + "**\n\n" + *sourceHeader.Phases[i].LegacyOverview
			}
			add(2, phase.ContentRef, phase.Title, description)
		}
		for j := range phase.Tasks {
			task := &phase.Tasks[j]
			if task.ContentRef != "" {
				continue
			}
			task.ContentRef = unique("work", task.ID)
			description := ""
			if task.DetailsRef != "" {
				description = "Technical details: [" + task.DetailsRef + "](#" + task.DetailsRef + ")."
			}
			add(2, task.ContentRef, task.Title, description)
		}
		for j := range phase.Acceptance {
			gate := &phase.Acceptance[j]
			if gate.ContentRef != "" {
				continue
			}
			gate.ContentRef = unique("gate", phase.ID+"-"+gate.ID)
			add(2, gate.ContentRef, gate.Title, "")
		}
	}
	for i := range tree.Acceptance {
		gate := &tree.Acceptance[i]
		if gate.ContentRef != "" {
			continue
		}
		gate.ContentRef = unique("terminal", gate.ID)
		add(2, gate.ContentRef, gate.Title, "")
	}
	// Put converted sections before existing semantic details so completed
	// task detail ranges remain byte-for-byte intact.
	details := strings.Join(sections, "\n\n")
	if originalDetails != "" {
		if details != "" {
			details += "\n\n"
		}
		details += originalDetails
	}
	return tree, details, nil
}
