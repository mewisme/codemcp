package plan

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

type VersionedDocument struct {
	schemaVersion      int
	legacy             Document
	canonical          V2CanonicalDocument
	tree               PlanTree
	legacyPhaseContext []string
}

func ParseVersioned(data []byte) (VersionedDocument, error) {
	version, err := DetectPlanSchemaVersion(data)
	if err != nil {
		return VersionedDocument{}, err
	}
	switch version {
	case 1:
		legacy, err := Parse(data)
		if err != nil {
			return VersionedDocument{}, err
		}
		return VersionedDocument{schemaVersion: 1, legacy: legacy}, nil
	case V2SchemaVersion:
		parsed, err := ParseV2Frontmatter(data, "", "")
		if err != nil {
			return VersionedDocument{}, err
		}
		canonical, err := NewV2CanonicalDocument(parsed.Tree, parsed.Details)
		if err != nil {
			return VersionedDocument{}, err
		}
		if parsed.HasLegacyPhaseOverview || parsed.Tree.ContentRef == "" {
			sum := sha256.Sum256(data)
			canonical.rendered = append([]byte(nil), data...)
			canonical.contentID = "sha256:" + hex.EncodeToString(sum[:])
		}
		return VersionedDocument{schemaVersion: V2SchemaVersion, canonical: canonical, tree: parsed.Tree, legacyPhaseContext: parsed.LegacyPhaseContext}, nil
	default:
		return VersionedDocument{}, validationError(ErrorInvalidFormat, "schema_version", 0, "unsupported plan schema version")
	}
}

func NewVersionedV2(tree PlanTree, details string) (VersionedDocument, error) {
	canonical, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		return VersionedDocument{}, err
	}
	parsed, err := ParseV2Frontmatter(canonical.Render(), tree.Name, tree.Worktree)
	if err != nil {
		return VersionedDocument{}, err
	}
	return VersionedDocument{schemaVersion: V2SchemaVersion, canonical: canonical, tree: parsed.Tree}, nil
}

func (document VersionedDocument) SchemaVersion() int {
	return document.schemaVersion
}

func (document VersionedDocument) WithArtifactMetadata(name, worktree string) (VersionedDocument, error) {
	if err := ValidateName(name); err != nil {
		return VersionedDocument{}, err
	}
	if err := ValidateWorktreeID(worktree); err != nil {
		return VersionedDocument{}, err
	}
	switch document.schemaVersion {
	case 1:
		updated, err := document.legacy.WithArtifactMetadata(name, worktree)
		if err != nil {
			return VersionedDocument{}, err
		}
		document.legacy = updated
		return document, nil
	case V2SchemaVersion:
		if document.tree.Name != name || document.tree.Worktree != worktree {
			return VersionedDocument{}, validationError(ErrorInvalidFormat, "name", 0, "plan identity or worktree differs from trusted artifact")
		}
		return document, nil
	default:
		return VersionedDocument{}, validationError(ErrorInvalidFormat, "schema_version", 0, "invalid document version")
	}
}

func (document VersionedDocument) Metadata() (Metadata, bool) {
	if document.schemaVersion == 1 {
		return document.legacy.Metadata()
	}
	if document.schemaVersion != V2SchemaVersion {
		return Metadata{}, false
	}
	return Metadata{
		Name:                document.tree.Name,
		Title:               document.tree.Title,
		Status:              document.canonical.Status(),
		Worktree:            document.tree.Worktree,
		PhaseCount:          document.canonical.Progress().TotalPhases,
		CompletedPhaseCount: document.canonical.Progress().CompletedPhases,
	}, true
}

func (document VersionedDocument) Title() string {
	if document.schemaVersion == 1 {
		return document.legacy.Title()
	}
	return document.tree.Title
}

func (document VersionedDocument) Status() Status {
	if document.schemaVersion == 1 {
		return document.legacy.Status()
	}
	return document.canonical.Status()
}

func (document VersionedDocument) PhaseCount() int {
	if document.schemaVersion == 1 {
		return document.legacy.PhaseCount()
	}
	return document.canonical.Progress().TotalPhases
}

func (document VersionedDocument) CompletedPhaseCount() int {
	if document.schemaVersion == 1 {
		return document.legacy.CompletedPhaseCount()
	}
	return document.canonical.Progress().CompletedPhases
}

func (document VersionedDocument) Scheduling() PlanScheduling {
	if document.schemaVersion != V2SchemaVersion {
		return PlanScheduling{}.Effective()
	}
	return document.tree.Scheduling.Effective()
}

func (document VersionedDocument) ExecutionMode() ExecutionMode {
	if document.schemaVersion != V2SchemaVersion {
		return ""
	}
	return document.tree.Execution.EffectiveMode()
}

func (document VersionedDocument) V2Tree() (PlanTree, bool) {
	if document.schemaVersion != V2SchemaVersion {
		return PlanTree{}, false
	}
	return document.tree, true
}

func (document VersionedDocument) NextAction() (V2NextAction, bool) {
	if document.schemaVersion != V2SchemaVersion {
		return V2NextAction{}, false
	}
	return document.tree.NextAction()
}

func (document VersionedDocument) NextPhase() (Phase, bool) {
	if document.schemaVersion == 1 {
		return document.legacy.NextPhase()
	}
	phaseID, _, exists := document.tree.NextIncompleteTask()
	if !exists {
		return Phase{}, false
	}
	for _, phase := range document.tree.Phases {
		if phase.ID == phaseID {
			return Phase{ID: phase.ID, Title: phase.Title}, true
		}
	}
	return Phase{}, false
}

func (document VersionedDocument) ContentID() string {
	if document.schemaVersion == 1 {
		return document.legacy.ContentID()
	}
	return document.canonical.ContentID()
}

func (document VersionedDocument) Render() []byte {
	if document.schemaVersion == 1 {
		return document.legacy.Render()
	}
	return document.canonical.Render()
}

func PreserveLegacyPhaseContext(previous, next VersionedDocument) (VersionedDocument, error) {
	if previous.schemaVersion != V2SchemaVersion || next.schemaVersion != V2SchemaVersion || len(previous.legacyPhaseContext) == 0 {
		return next, nil
	}
	parsed, err := ParseV2Frontmatter(next.Render(), next.tree.Name, next.tree.Worktree)
	if err != nil {
		return VersionedDocument{}, err
	}
	details := parsed.Details
	for _, context := range previous.legacyPhaseContext {
		if !strings.Contains(details, context) {
			details = strings.TrimSpace(details + "\n\n" + context)
		}
	}
	return NewVersionedV2(next.tree, details)
}

func ValidateVersionedUpdate(previous, next VersionedDocument) error {
	if previous.schemaVersion != next.schemaVersion {
		return validationError(ErrorStateRegression, "schema_version", 0, "plan schema version cannot change during update")
	}
	switch previous.schemaVersion {
	case 1:
		return ValidateUpdate(previous.legacy, next.legacy)
	case V2SchemaVersion:
		if err := ValidatePlanTreeUpdate(previous.tree, next.tree); err != nil {
			return err
		}
		previousDetails, err := ParseV2Frontmatter(previous.Render(), previous.tree.Name, previous.tree.Worktree)
		if err != nil {
			return err
		}
		nextDetails, err := ParseV2Frontmatter(next.Render(), next.tree.Name, next.tree.Worktree)
		if err != nil {
			return err
		}
		for _, context := range previous.legacyPhaseContext {
			if !strings.Contains(nextDetails.Details, context) {
				return validationError(ErrorStateRegression, "details", 0, "legacy phase context cannot be discarded")
			}
		}
		for _, phase := range previous.tree.Phases {
			for _, task := range phase.Tasks {
				if task.Status == TaskCompleted && task.ContentRef != "" {
					before, exists := previousDetails.DetailByRef(task.ContentRef)
					after, remains := nextDetails.DetailByRef(task.ContentRef)
					if !exists || !remains || before != after {
						return validationError(ErrorStateRegression, "content_ref", 0, "Markdown content for completed work cannot change")
					}
				}
				if task.Status != TaskCompleted || task.DetailsRef == "" {
					continue
				}
				before, exists := previousDetails.DetailByRef(task.DetailsRef)
				after, remains := nextDetails.DetailByRef(task.DetailsRef)
				if !exists || !remains || before != after {
					return validationError(ErrorStateRegression, "details", 0, "technical details for completed work cannot change")
				}
			}
		}
		return nil
	default:
		return validationError(ErrorInvalidFormat, "schema_version", 0, "unknown plan schema")
	}
}

func (document VersionedDocument) AssertVersion(version int) error {
	if document.schemaVersion != version {
		return fmt.Errorf("plan document schema version %d cannot be written using version %d authoring", document.schemaVersion, version)
	}
	return nil
}
