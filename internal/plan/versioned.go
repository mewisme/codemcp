package plan

import "fmt"

type VersionedDocument struct {
	schemaVersion int
	legacy        Document
	canonical     V2CanonicalDocument
	tree          PlanTree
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
		return VersionedDocument{schemaVersion: V2SchemaVersion, canonical: canonical, tree: parsed.Tree}, nil
	default:
		return VersionedDocument{}, validationError(ErrorInvalidFormat, "schema_version", 0, "unsupported plan schema version")
	}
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

func (document VersionedDocument) AssertVersion(version int) error {
	if document.schemaVersion != version {
		return fmt.Errorf("plan document schema version %d cannot be written using version %d authoring", document.schemaVersion, version)
	}
	return nil
}
