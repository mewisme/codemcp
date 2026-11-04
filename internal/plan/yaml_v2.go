package plan

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const (
	V2SchemaVersion  = 2
	MaxV2HeaderBytes = MaxDocumentBytes
	MaxV2YAMLDepth   = 16
	MaxV2YAMLNodes   = 65536
)

type V2PhaseStatus string

const (
	V2PhasePending    V2PhaseStatus = "pending"
	V2PhaseInProgress V2PhaseStatus = "in_progress"
	V2PhaseBlocked    V2PhaseStatus = "blocked"
	V2PhaseCompleted  V2PhaseStatus = "completed"
)

type V2Progress struct {
	TotalPhases      int    `yaml:"total_phases" json:"total_phases"`
	CompletedPhases  int    `yaml:"completed_phases" json:"completed_phases"`
	TotalTasks       int    `yaml:"total_tasks" json:"total_tasks"`
	CompletedTasks   int    `yaml:"completed_tasks" json:"completed_tasks"`
	NextPhaseID      string `yaml:"next_phase_id,omitempty" json:"next_phase_id,omitempty"`
	NextTaskID       string `yaml:"next_task_id,omitempty" json:"next_task_id,omitempty"`
	NextAcceptanceID string `yaml:"next_acceptance_id,omitempty" json:"next_acceptance_id,omitempty"`
}

type V2PlanData struct {
	Tree                   PlanTree
	Details                string
	DetailSections         []V2DetailSection
	Status                 Status
	Progress               V2Progress
	LegacyPhaseContext     []string
	HasLegacyPhaseOverview bool
}

type v2PhaseHeader struct {
	ID             string           `yaml:"id"`
	Title          string           `yaml:"title,omitempty"`
	ContentRef     string           `yaml:"content_ref,omitempty"`
	LegacyOverview *string          `yaml:"overview,omitempty"`
	Status         V2PhaseStatus    `yaml:"status,omitempty"`
	Tasks          []TreeTask       `yaml:"tasks"`
	Acceptance     []TreeAcceptance `yaml:"acceptance,omitempty"`
}

type v2Header struct {
	SchemaVersion int              `yaml:"schema_version"`
	Name          string           `yaml:"name"`
	Title         string           `yaml:"title,omitempty"`
	Overview      string           `yaml:"overview,omitempty"`
	ContentRef    string           `yaml:"content_ref,omitempty"`
	Worktree      string           `yaml:"worktree"`
	Execution     ExecutionPolicy  `yaml:"execution"`
	Scheduling    *PlanScheduling  `yaml:"scheduling,omitempty"`
	Status        Status           `yaml:"status,omitempty"`
	Progress      *V2Progress      `yaml:"progress,omitempty"`
	Phases        []v2PhaseHeader  `yaml:"phases"`
	Acceptance    []TreeAcceptance `yaml:"acceptance"`
}

type v2FieldSpec struct {
	kind     yaml.Kind
	required bool
	fields   map[string]v2FieldSpec
	item     *v2FieldSpec
}

func v2Scalar(required bool) v2FieldSpec {
	return v2FieldSpec{kind: yaml.ScalarNode, required: required}
}

func v2Object(required bool, fields map[string]v2FieldSpec) v2FieldSpec {
	return v2FieldSpec{kind: yaml.MappingNode, required: required, fields: fields}
}

func v2List(required bool, item v2FieldSpec) v2FieldSpec {
	return v2FieldSpec{kind: yaml.SequenceNode, required: required, item: &item}
}

func v2Schema() v2FieldSpec {
	task := v2Object(true, map[string]v2FieldSpec{
		"id": v2Scalar(true), "title": v2Scalar(true), "status": v2Scalar(true),
		"blocked_reason": v2Scalar(false), "details_ref": v2Scalar(false), "evidence": v2Scalar(false),
	})
	acceptance := v2Object(true, map[string]v2FieldSpec{
		"id": v2Scalar(true), "title": v2Scalar(true), "status": v2Scalar(true),
		"blocked_reason": v2Scalar(false),
	})
	phase := v2Object(true, map[string]v2FieldSpec{
		"id": v2Scalar(true), "title": v2Scalar(true),
		"status": v2Scalar(false), "tasks": v2List(true, task), "acceptance": v2List(false, acceptance),
	})
	return v2Object(true, map[string]v2FieldSpec{
		"schema_version": v2Scalar(true),
		"name":           v2Scalar(true),
		"title":          v2Scalar(true),
		"overview":       v2Scalar(false),
		"worktree":       v2Scalar(true),
		"execution":      v2Object(false, map[string]v2FieldSpec{"mode": v2Scalar(true)}),
		"scheduling": v2Object(false, map[string]v2FieldSpec{
			"priority": v2Scalar(false), "priority_reason": v2Scalar(false),
			"availability": v2Scalar(false), "hold_reason": v2Scalar(false),
			"depends_on": v2List(false, v2Scalar(true)), "preemption": v2Scalar(false),
		}),
		"status": v2Scalar(false),
		"progress": v2Object(false, map[string]v2FieldSpec{
			"total_phases": v2Scalar(true), "completed_phases": v2Scalar(true),
			"total_tasks": v2Scalar(true), "completed_tasks": v2Scalar(true),
			"next_phase_id": v2Scalar(false), "next_task_id": v2Scalar(false), "next_acceptance_id": v2Scalar(false),
		}),
		"phases":     v2List(true, phase),
		"acceptance": v2List(true, acceptance),
	})
}

func v2ReadSchema() v2FieldSpec {
	schema := v2Schema()
	schema.fields["phases"].item.fields["overview"] = v2Scalar(false)
	return schema
}

func v2ContentReadSchema() v2FieldSpec {
	schema := v2Schema()
	delete(schema.fields, "title")
	delete(schema.fields, "overview")
	schema.fields["content_ref"] = v2Scalar(true)
	phase := schema.fields["phases"].item
	delete(phase.fields, "title")
	phase.fields["content_ref"] = v2Scalar(true)
	task := phase.fields["tasks"].item
	delete(task.fields, "title")
	task.fields["content_ref"] = v2Scalar(true)
	delete(task.fields, "details_ref")
	acceptance := schema.fields["acceptance"].item
	delete(acceptance.fields, "title")
	acceptance.fields["content_ref"] = v2Scalar(true)
	phaseAcceptance := phase.fields["acceptance"].item
	delete(phaseAcceptance.fields, "title")
	phaseAcceptance.fields["content_ref"] = v2Scalar(true)
	return schema
}

func v2HasField(root *yaml.Node, field string) bool {
	for index := 0; index+1 < len(root.Content); index += 2 {
		if root.Content[index].Value == field {
			return true
		}
	}
	return false
}

func ParseV2Frontmatter(data []byte, expectedName, expectedWorktree string) (V2PlanData, error) {
	root, details, err := decodeV2YAMLDocument(data)
	if err != nil {
		return V2PlanData{}, err
	}
	contentRefs := v2HasField(root, "content_ref")
	schema := v2ReadSchema()
	if contentRefs {
		schema = v2ContentReadSchema()
	}
	if err := validateV2Node(root, schema, "frontmatter", 0, new(int)); err != nil {
		return V2PlanData{}, err
	}
	var header v2Header
	if err := root.Decode(&header); err != nil {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "frontmatter", 0, "frontmatter contains invalid scalar values")
	}
	if header.SchemaVersion != V2SchemaVersion {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "schema_version", 0, "unsupported plan schema version")
	}
	tree := PlanTree{
		Name: header.Name, Title: header.Title, Overview: header.Overview, ContentRef: header.ContentRef,
		Worktree: header.Worktree, Execution: header.Execution,
		Acceptance: header.Acceptance,
		Phases:     make([]TreePhase, 0, len(header.Phases)),
	}
	if header.Scheduling != nil {
		tree.Scheduling = *header.Scheduling
	}
	var legacyPhaseContext []string
	hasLegacyPhaseOverview := false
	for _, phase := range header.Phases {
		tree.Phases = append(tree.Phases, TreePhase{
			ID: phase.ID, Title: phase.Title, ContentRef: phase.ContentRef, Tasks: phase.Tasks, Acceptance: phase.Acceptance,
		})
		if phase.LegacyOverview != nil {
			hasLegacyPhaseOverview = true
			if *phase.LegacyOverview != "" {
				legacyPhaseContext = append(legacyPhaseContext, "**Context for "+phase.Title+"**\n\n"+*phase.LegacyOverview)
			}
		}
	}
	if contentRefs {
		if err := hydrateV2ContentTree(&tree, details); err != nil {
			return V2PlanData{}, err
		}
	} else if !v2HasField(root, "overview") {
		_, overview, err := ParseCanonicalDetails(tree, details)
		if err != nil {
			return V2PlanData{}, err
		}
		tree.Overview = overview
	}
	if err := tree.Validate(); err != nil {
		return V2PlanData{}, err
	}
	if expectedName != "" && tree.Name != expectedName {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "name", 0, "plan name does not match trusted artifact identity")
	}
	if expectedWorktree != "" && tree.Worktree != expectedWorktree {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "worktree", 0, "worktree does not match trusted scope")
	}
	progress := tree.DerivedV2Progress()
	status := tree.DerivedV2Status()
	if header.Status != "" && header.Status != status {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "status", 0, "authored plan status differs from server-derived status")
	}
	if header.Progress != nil && *header.Progress != progress {
		return V2PlanData{}, validationError(ErrorInvalidFormat, "progress", 0, "authored progress differs from server-derived counts or next task")
	}
	for index, phase := range header.Phases {
		if phase.Status != "" && phase.Status != tree.Phases[index].DerivedV2Status() {
			return V2PlanData{}, validationError(ErrorInvalidFormat, fmt.Sprintf("phases[%d].status", index), 0, "authored phase status differs from server-derived state")
		}
	}
	if len(legacyPhaseContext) > 0 {
		details = strings.TrimSpace(details + "\n\n" + strings.Join(legacyPhaseContext, "\n\n"))
	}
	var sections []V2DetailSection
	if !contentRefs && !v2HasField(root, "overview") {
		sections, _, err = ParseCanonicalDetails(tree, details)
	} else {
		sections, err = ParseV2MarkdownDetails(tree, details)
	}
	if err != nil {
		return V2PlanData{}, err
	}
	return V2PlanData{Tree: tree, Details: details, DetailSections: sections, Status: status, Progress: progress, LegacyPhaseContext: legacyPhaseContext, HasLegacyPhaseOverview: hasLegacyPhaseOverview}, nil
}

func DetectPlanSchemaVersion(data []byte) (int, error) {
	if !bytes.HasPrefix(data, []byte("---\n")) && !bytes.HasPrefix(data, []byte("---\r\n")) {
		return 1, nil
	}
	root, _, err := decodeV2YAMLDocument(data)
	if err != nil {
		return 0, err
	}
	if root.Kind != yaml.MappingNode {
		return 0, validationError(ErrorInvalidFormat, "frontmatter", 0, "frontmatter root must be an object")
	}
	for index := 0; index+1 < len(root.Content); index += 2 {
		key := root.Content[index]
		if key.Value != "schema_version" {
			continue
		}
		value := root.Content[index+1]
		if value.Kind != yaml.ScalarNode || value.Tag != "!!int" || value.Value != "2" {
			return 0, validationError(ErrorInvalidFormat, "schema_version", value.Line, "unsupported plan schema version")
		}
		return V2SchemaVersion, nil
	}
	return 1, nil
}

func decodeV2YAMLDocument(data []byte) (*yaml.Node, string, error) {
	if len(data) > MaxDocumentBytes {
		return nil, "", validationError(ErrorTooLarge, "document", 0, "plan document exceeds size limit")
	}
	if !utf8.Valid(data) {
		return nil, "", validationError(ErrorInvalidUTF8, "document", 0, "plan document must contain valid UTF-8")
	}
	value := normalizeNewlines(string(data))
	if !strings.HasPrefix(value, "---\n") {
		return nil, "", validationError(ErrorInvalidFormat, "frontmatter", 1, "plan must start with YAML frontmatter")
	}
	after := value[len("---\n"):]
	closeIndex := strings.Index(after, "\n---\n")
	if closeIndex < 0 {
		return nil, "", validationError(ErrorInvalidFormat, "frontmatter", 0, "YAML frontmatter must have a closing delimiter")
	}
	header := after[:closeIndex] + "\n"
	if len(header) > MaxV2HeaderBytes {
		return nil, "", validationError(ErrorTooLarge, "frontmatter", 0, "YAML frontmatter exceeds size limit")
	}
	details := strings.TrimPrefix(after[closeIndex+len("\n---\n"):], "\n")
	if len(details) > MaxPlanContentBytes {
		return nil, "", validationError(ErrorTooLarge, "details", 0, "Markdown detail body exceeds size limit")
	}
	var doc yaml.Node
	decoder := yaml.NewDecoder(strings.NewReader(header))
	if err := decoder.Decode(&doc); err != nil {
		return nil, "", validationError(ErrorInvalidFormat, "frontmatter", 0, "invalid YAML document")
	}
	var excess yaml.Node
	if err := decoder.Decode(&excess); err != io.EOF {
		return nil, "", validationError(ErrorInvalidFormat, "frontmatter", 0, "multiple YAML documents are not supported")
	}
	if len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return nil, "", validationError(ErrorInvalidFormat, "frontmatter", 0, "frontmatter root must be an object")
	}
	return doc.Content[0], details, nil
}

func validateV2Node(node *yaml.Node, spec v2FieldSpec, field string, depth int, nodes *int) error {
	*nodes++
	if depth > MaxV2YAMLDepth || *nodes > MaxV2YAMLNodes {
		return validationError(ErrorTooLarge, field, node.Line, "YAML nesting or node count exceeds limit")
	}
	if node.Alias != nil || node.Anchor != "" || node.Kind == yaml.AliasNode || node.Style&yaml.TaggedStyle != 0 {
		return validationError(ErrorInvalidFormat, field, node.Line, "YAML aliases, anchors and explicit tags are not supported")
	}
	if node.Kind != spec.kind {
		return validationError(ErrorInvalidFormat, field, node.Line, "invalid YAML value kind")
	}
	switch node.Kind {
	case yaml.MappingNode:
		if node.Tag != "!!map" {
			return validationError(ErrorInvalidFormat, field, node.Line, "invalid object tag")
		}
		seen := make(map[string]struct{}, len(node.Content)/2)
		for index := 0; index+1 < len(node.Content); index += 2 {
			key, value := node.Content[index], node.Content[index+1]
			if key.Kind != yaml.ScalarNode || key.Tag != "!!str" || key.Style&yaml.TaggedStyle != 0 || key.Anchor != "" {
				return validationError(ErrorInvalidFormat, field, key.Line, "mapping keys must be ordinary strings")
			}
			childSpec, exists := spec.fields[key.Value]
			if !exists {
				return validationError(ErrorInvalidFormat, field, key.Line, "unknown YAML field")
			}
			if _, exists := seen[key.Value]; exists {
				return validationError(ErrorInvalidFormat, field+"."+key.Value, key.Line, "duplicate YAML field")
			}
			seen[key.Value] = struct{}{}
			if err := validateV2Node(value, childSpec, field+"."+key.Value, depth+1, nodes); err != nil {
				return err
			}
		}
		for key, childSpec := range spec.fields {
			if childSpec.required {
				if _, exists := seen[key]; !exists {
					return validationError(ErrorInvalidFormat, field+"."+key, node.Line, "required YAML field is missing")
				}
			}
		}
	case yaml.SequenceNode:
		if node.Tag != "!!seq" {
			return validationError(ErrorInvalidFormat, field, node.Line, "invalid sequence tag")
		}
		for index, child := range node.Content {
			if err := validateV2Node(child, *spec.item, fmt.Sprintf("%s[%d]", field, index), depth+1, nodes); err != nil {
				return err
			}
		}
	case yaml.ScalarNode:
		if node.Tag != "!!str" && node.Tag != "!!int" {
			return validationError(ErrorInvalidFormat, field, node.Line, "invalid YAML scalar type")
		}
		if field == "frontmatter.schema_version" ||
			strings.HasSuffix(field, ".total_phases") ||
			strings.HasSuffix(field, ".completed_phases") ||
			strings.HasSuffix(field, ".total_tasks") ||
			strings.HasSuffix(field, ".completed_tasks") {
			if node.Tag != "!!int" || !isV2UnsignedDecimal(node.Value) {
				return validationError(ErrorInvalidFormat, field, node.Line, "field requires a non-negative decimal integer")
			}
		} else if node.Tag != "!!str" {
			return validationError(ErrorInvalidFormat, field, node.Line, "field requires a string")
		}
	}
	return nil
}

func isV2UnsignedDecimal(value string) bool {
	if value == "0" {
		return true
	}
	if len(value) == 0 || value[0] < '1' || value[0] > '9' {
		return false
	}
	for index := 1; index < len(value); index++ {
		if value[index] < '0' || value[index] > '9' {
			return false
		}
	}
	return true
}

func (tree PlanTree) DerivedV2Progress() V2Progress {
	progress := V2Progress{TotalPhases: len(tree.Phases)}
	for _, phase := range tree.Phases {
		if phase.DerivedV2Status() == V2PhaseCompleted {
			progress.CompletedPhases++
		}
		for _, task := range phase.Tasks {
			progress.TotalTasks++
			if task.Status == TaskCompleted {
				progress.CompletedTasks++
			}
		}
	}
	if action, ok := tree.NextAction(); ok {
		progress.NextPhaseID = action.PhaseID
		progress.NextTaskID = action.TaskID
		progress.NextAcceptanceID = action.AcceptanceID
	}
	return progress
}

func (phase TreePhase) DerivedV2Status() V2PhaseStatus {
	allDone := true
	activity := false
	blocked := false
	for _, task := range phase.Tasks {
		allDone = allDone && task.Status == TaskCompleted
		activity = activity || task.Status != TaskPending
		blocked = blocked || task.Status == TaskBlocked
	}
	if allDone && len(phase.Tasks) > 0 && !hasIncompleteAcceptance(phase.Acceptance) {
		return V2PhaseCompleted
	}
	for _, gate := range phase.Acceptance {
		blocked = blocked || gate.Status == TaskBlocked
		activity = activity || gate.Status != TaskPending
	}
	if blocked {
		return V2PhaseBlocked
	}
	if activity {
		return V2PhaseInProgress
	}
	return V2PhasePending
}

func (tree PlanTree) DerivedV2Status() Status {
	progress := tree.DerivedV2Progress()
	if progress.CompletedPhases == progress.TotalPhases && len(tree.Acceptance) > 0 {
		done := true
		for _, gate := range tree.Acceptance {
			if gate.Status != TaskCompleted {
				done = false
			}
		}
		if done {
			return StatusCompleted
		}
	}
	if progress.CompletedTasks > 0 || progress.CompletedPhases > 0 || progress.TotalTasks != 0 {
		for _, phase := range tree.Phases {
			for _, task := range phase.Tasks {
				if task.Status != TaskPending {
					return StatusInProgress
				}
			}
		}
	}
	return StatusPending
}
