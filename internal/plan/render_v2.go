package plan

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"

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
	var errContent error
	tree, normalized, _, errContent = prepareCanonicalPlan(tree, normalized)
	if errContent != nil {
		return V2CanonicalDocument{}, errContent
	}
	progress := tree.DerivedV2Progress()
	status := tree.DerivedV2Status()
	header := v2Header{
		SchemaVersion: V2SchemaVersion,
		Name:          tree.Name,
		Title:         tree.Title,
		Worktree:      tree.Worktree,
		Execution:     ExecutionPolicy{Mode: tree.Execution.EffectiveMode()},
		Phases:        make([]v2PhaseHeader, 0, len(tree.Phases)),
		Acceptance:    make([]TreeAcceptance, 0, len(tree.Acceptance)),
	}
	if tree.Scheduling.IsExplicit() {
		policy := tree.Scheduling
		header.Scheduling = &policy
	}
	for _, phase := range tree.Phases {
		tasks := make([]TreeTask, len(phase.Tasks))
		copy(tasks, phase.Tasks)
		for index := range tasks {
			tasks[index].DetailsRef = ""
		}
		acceptance := make([]TreeAcceptance, len(phase.Acceptance))
		copy(acceptance, phase.Acceptance)
		header.Phases = append(header.Phases, v2PhaseHeader{
			ID:         phase.ID,
			Title:      phase.Title,
			Tasks:      tasks,
			Acceptance: acceptance,
		})
	}
	header.Acceptance = append(header.Acceptance, tree.Acceptance...)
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
