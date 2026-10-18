package plan

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"
)

type V2CanonicalDocument struct {
	rendered  []byte
	contentID string
	status    Status
	progress  V2Progress
}

func NewV2CanonicalDocument(tree PlanTree, details string) (V2CanonicalDocument, error) {
	normalized, err := normalizeBody("details", details, MaxPlanContentBytes)
	if err != nil {
		return V2CanonicalDocument{}, err
	}
	if _, err := ParseV2MarkdownDetails(tree, normalized); err != nil {
		return V2CanonicalDocument{}, err
	}
	var errContent error
	tree, normalized, errContent = v2PrepareContentTree(tree, normalized)
	if errContent != nil {
		return V2CanonicalDocument{}, errContent
	}
	progress := tree.DerivedV2Progress()
	status := tree.DerivedV2Status()
	header := v2Header{
		SchemaVersion: V2SchemaVersion,
		Name:          tree.Name,
		ContentRef:    tree.ContentRef,
		Worktree:      tree.Worktree,
		Execution:     ExecutionPolicy{Mode: tree.Execution.EffectiveMode()},
		Status:        status,
		Progress:      &progress,
		Phases:        make([]v2PhaseHeader, 0, len(tree.Phases)),
		Acceptance:    make([]TreeAcceptance, 0, len(tree.Acceptance)),
	}
	if tree.Scheduling.IsExplicit() {
		policy := tree.Scheduling
		header.Scheduling = &policy
	}
	for _, phase := range tree.Phases {
		tasks := make([]TreeTask, len(phase.Tasks))
		for index, task := range phase.Tasks {
			task.Title = ""
			task.DetailsRef = ""
			tasks[index] = task
		}
		acceptance := make([]TreeAcceptance, len(phase.Acceptance))
		for index, gate := range phase.Acceptance {
			gate.Title = ""
			acceptance[index] = gate
		}
		header.Phases = append(header.Phases, v2PhaseHeader{
			ID:         phase.ID,
			ContentRef: phase.ContentRef,
			Status:     phase.DerivedV2Status(),
			Tasks:      tasks,
			Acceptance: acceptance,
		})
	}
	for _, gate := range tree.Acceptance {
		gate.Title = ""
		header.Acceptance = append(header.Acceptance, gate)
	}
	encoded, err := yaml.Marshal(header)
	if err != nil {
		return V2CanonicalDocument{}, validationError(ErrorInvalidFormat, "frontmatter", 0, "cannot encode typed plan metadata")
	}
	if len(encoded) > MaxV2HeaderBytes {
		return V2CanonicalDocument{}, validationError(ErrorTooLarge, "frontmatter", 0, "encoded YAML frontmatter exceeds size limit")
	}
	rendered := make([]byte, 0, len(encoded)+len(normalized)+12)
	rendered = append(rendered, "---\n"...)
	rendered = append(rendered, encoded...)
	rendered = append(rendered, "---\n\n"...)
	rendered = append(rendered, normalized...)
	rendered = append(rendered, '\n')
	if len(rendered) > MaxDocumentBytes {
		return V2CanonicalDocument{}, validationError(ErrorTooLarge, "document", 0, fmt.Sprintf("canonical document exceeds %d bytes", MaxDocumentBytes))
	}
	if _, err := ParseV2Frontmatter(rendered, tree.Name, tree.Worktree); err != nil {
		return V2CanonicalDocument{}, err
	}
	sum := sha256.Sum256(rendered)
	return V2CanonicalDocument{
		rendered:  rendered,
		contentID: "sha256:" + hex.EncodeToString(sum[:]),
		status:    status,
		progress:  progress,
	}, nil
}

func v2PrepareContentTree(tree PlanTree, markdown string) (PlanTree, string, error) {
	sections, err := ParseV2MarkdownDetails(tree, markdown)
	if err != nil {
		return PlanTree{}, "", err
	}
	occupied := make(map[string]bool, len(sections))
	for _, section := range sections {
		occupied[section.Ref] = true
	}
	if tree.ContentRef == "" {
		tree.Phases = append([]TreePhase(nil), tree.Phases...)
		for index := range tree.Phases {
			phase := &tree.Phases[index]
			phase.Tasks = append([]TreeTask(nil), phase.Tasks...)
			phase.Acceptance = append([]TreeAcceptance(nil), phase.Acceptance...)
		}
		tree.Acceptance = append([]TreeAcceptance(nil), tree.Acceptance...)
	}
	var appendContent strings.Builder
	appendSection := func(ref *string, title, preferred string) error {
		if *ref == "" {
			candidate := strings.ToLower(preferred)
			for counter := 2; occupied[candidate]; counter++ {
				candidate = fmt.Sprintf("%s-%d", preferred, counter)
			}
			*ref = candidate
			occupied[candidate] = true
			appendContent.WriteString("\n\n## " + title + " {#" + candidate + "}")
		}
		return validateTreeContentRef(*ref, "content_ref")
	}
	if tree.ContentRef != "" {
		if err := validateTreeContentRef(tree.ContentRef, "content_ref"); err != nil {
			return PlanTree{}, "", err
		}
	}
	if tree.ContentRef == "" {
		ref := "plan-overview"
		for suffix := 2; occupied[ref]; suffix++ {
			ref = fmt.Sprintf("plan-overview-%d", suffix)
		}
		tree.ContentRef = ref
		markdown = "# " + tree.Title + " {#" + ref + "}\n\n" + tree.Overview + "\n\n" + markdown
		occupied[ref] = true
	}
	for phaseIndex := range tree.Phases {
		phase := &tree.Phases[phaseIndex]
		if err := appendSection(&phase.ContentRef, phase.Title, fmt.Sprintf("phase-content-%s", strings.ToLower(phase.ID))); err != nil {
			return PlanTree{}, "", err
		}
		for taskIndex := range phase.Tasks {
			task := &phase.Tasks[taskIndex]
			if task.ContentRef == "" && task.DetailsRef != "" {
				for _, section := range sections {
					if section.Ref == task.DetailsRef && section.Heading == task.Title {
						task.ContentRef = task.DetailsRef
						break
					}
				}
			}
			if err := appendSection(&task.ContentRef, task.Title, fmt.Sprintf("task-content-%s", strings.ReplaceAll(task.ID, ".", "-"))); err != nil {
				return PlanTree{}, "", err
			}
		}
		for gateIndex := range phase.Acceptance {
			gate := &phase.Acceptance[gateIndex]
			if err := appendSection(&gate.ContentRef, gate.Title, fmt.Sprintf("phase-acceptance-%s-%s", strings.ToLower(phase.ID), strings.ToLower(gate.ID))); err != nil {
				return PlanTree{}, "", err
			}
		}
	}
	for index := range tree.Acceptance {
		gate := &tree.Acceptance[index]
		if err := appendSection(&gate.ContentRef, gate.Title, fmt.Sprintf("plan-acceptance-%s", strings.ToLower(gate.ID))); err != nil {
			return PlanTree{}, "", err
		}
	}
	markdown = strings.TrimSpace(markdown + appendContent.String())
	if len(markdown) > MaxPlanContentBytes {
		return PlanTree{}, "", validationError(ErrorTooLarge, "details", 0, "Markdown detail body exceeds size limit")
	}
	if err := hydrateV2ContentTree(&tree, markdown); err != nil {
		return PlanTree{}, "", err
	}
	if err := tree.Validate(); err != nil {
		return PlanTree{}, "", err
	}
	return tree, markdown, nil
}

func ParseV2CanonicalDocument(data []byte, expectedName, expectedWorktree string) (V2CanonicalDocument, error) {
	parsed, err := ParseV2Frontmatter(data, expectedName, expectedWorktree)
	if err != nil {
		return V2CanonicalDocument{}, err
	}
	return NewV2CanonicalDocument(parsed.Tree, parsed.Details)
}

func (document V2CanonicalDocument) Render() []byte {
	return append([]byte(nil), document.rendered...)
}

func (document V2CanonicalDocument) ContentID() string {
	return document.contentID
}

func (document V2CanonicalDocument) Status() Status {
	return document.status
}

func (document V2CanonicalDocument) Progress() V2Progress {
	return document.progress
}

func (document V2CanonicalDocument) NextIncompleteTask() (string, string, bool) {
	if document.progress.NextPhaseID == "" {
		return "", "", false
	}
	return document.progress.NextPhaseID, document.progress.NextTaskID, true
}
