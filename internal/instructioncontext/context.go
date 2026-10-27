package instructioncontext

import (
	"time"

	"go.mewis.me/codemcp/internal/rules"
	"go.mewis.me/codemcp/internal/skills"
)

type SectionKind string

const (
	SectionUser    SectionKind = "user"
	SectionProject SectionKind = "project"
	SectionRule    SectionKind = "rule"
	SectionImport  SectionKind = "import"
)

type Section struct {
	Path          string      `json:"path"`
	Kind          SectionKind `json:"kind"`
	Source        string      `json:"source,omitempty"`
	Content       string      `json:"content"`
	Truncated     bool        `json:"truncated"`
	OriginalBytes int         `json:"original_bytes,omitempty"`
	LoadedBytes   int         `json:"loaded_bytes"`
}

type ProjectMemoryBundle struct {
	Root            string    `json:"root"`
	WorkspaceRoots  []string  `json:"workspace_roots"`
	Sections        []Section `json:"sections"`
	Imports         []Section `json:"imports,omitempty"`
	TotalBytes      int       `json:"total_bytes"`
	BudgetBytes     int       `json:"budget_bytes"`
	BudgetTruncated bool      `json:"budget_truncated"`
	LoadedAt        time.Time `json:"loaded_at"`
}

type EnvironmentSnapshot struct {
	Platform       string   `json:"platform"`
	OS             string   `json:"os"`
	Arch           string   `json:"arch"`
	Go             string   `json:"go"`
	PID            int      `json:"pid"`
	WorkspaceID    string   `json:"workspace_id"`
	WorkspaceRoot  string   `json:"workspace_root"`
	CWD            string   `json:"cwd"`
	EffectiveRoots []string `json:"effective_roots"`
}

type GitSnapshot struct {
	Skipped         bool     `json:"skipped,omitempty"`
	IsRepo          bool     `json:"is_repo"`
	Root            string   `json:"root,omitempty"`
	Branch          string   `json:"branch,omitempty"`
	StatusShort     string   `json:"status_short,omitempty"`
	StatusTruncated bool     `json:"status_truncated,omitempty"`
	RecentCommits   []string `json:"recent_commits,omitempty"`
	Error           string   `json:"error,omitempty"`
}

type AutoMemorySnapshot struct {
	Loaded                  bool   `json:"loaded"`
	Content                 string `json:"content,omitempty"`
	Bytes                   int    `json:"bytes"`
	Entries                 int    `json:"entries"`
	Query                   string `json:"query,omitempty"`
	Truncated               bool   `json:"truncated,omitempty"`
	OptimizationRecommended bool   `json:"optimization_recommended,omitempty"`
}

type ToolProfile struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type ToolCapabilityGroup struct {
	Domain    string   `json:"domain"`
	Tools     []string `json:"tools"`
	Truncated bool     `json:"truncated,omitempty"`
}

type ToolCapabilities struct {
	Groups        []ToolCapabilityGroup `json:"groups"`
	TotalTools    int                   `json:"total_tools"`
	IncludedTools int                   `json:"included_tools"`
	Truncated     bool                  `json:"truncated,omitempty"`
}

type ToolInventory struct {
	Profile      ToolProfile
	Capabilities *ToolCapabilities
}

type SourceSnapshot struct {
	Provider string   `json:"provider"`
	Kind     string   `json:"kind"`
	Scope    string   `json:"scope,omitempty"`
	Paths    []string `json:"paths"`
	Count    int      `json:"count"`
	Enabled  bool     `json:"enabled"`
	Loaded   bool     `json:"loaded"`
}

type IntegrationInstruction struct {
	ID      string `json:"id"`
	Source  string `json:"source"`
	Content string `json:"content"`
}

type IntegrationDiagnostic struct {
	ID      string `json:"id"`
	Source  string `json:"source"`
	State   string `json:"state"`
	Message string `json:"message"`
}

type InstructionBlockBudget struct {
	Title         string `json:"title"`
	Required      bool   `json:"required"`
	Included      bool   `json:"included"`
	Truncated     bool   `json:"truncated,omitempty"`
	OriginalBytes int    `json:"original_bytes"`
	RenderedBytes int    `json:"rendered_bytes"`
}

type ResponseMode string

const (
	ResponseFull      ResponseMode = "full"
	ResponseManifest  ResponseMode = "manifest"
	ResponseDelta     ResponseMode = "delta"
	ResponseLazyRules ResponseMode = "lazy_rules"
)

type InstructionBlockRevision struct {
	Title      string `json:"title"`
	Revision   string `json:"revision"`
	Bytes      int    `json:"bytes"`
	Content    string `json:"content,omitempty"`
	Unchanged  bool   `json:"unchanged,omitempty"`
	Structured bool   `json:"structured,omitempty"`
}

type InstructionRuleSpan struct {
	Index  int `json:"index"`
	Offset int `json:"offset"`
	Bytes  int `json:"bytes"`
}

type InstructionRuleContent struct {
	Index   int    `json:"index"`
	Content string `json:"content"`
}

type InstructionRuleMetadata struct {
	Index       int      `json:"index"`
	Path        string   `json:"path"`
	Source      string   `json:"source"`
	Patterns    []string `json:"patterns,omitempty"`
	AlwaysApply bool     `json:"always_apply"`
	Required    bool     `json:"required"`
	Revision    string   `json:"revision"`
	Bytes       int      `json:"bytes"`
}

type InstructionManifest struct {
	Version       int                        `json:"version"`
	Revision      string                     `json:"revision"`
	Bytes         int                        `json:"bytes"`
	Blocks        []InstructionBlockRevision `json:"blocks"`
	RuleSpans     []InstructionRuleSpan      `json:"rule_spans,omitempty"`
	RuleContents  []InstructionRuleContent   `json:"rule_contents,omitempty"`
	RuleRevisions []string                   `json:"rule_revisions,omitempty"`
	RulesRevision string                     `json:"rules_revision,omitempty"`
	RuleMetadata  []InstructionRuleMetadata  `json:"rule_metadata,omitempty"`
}

type InstructionContext struct {
	Root                    string                   `json:"root"`
	WorkspaceID             string                   `json:"workspace_id"`
	WorkspaceRoots          []string                 `json:"workspace_roots"`
	Environment             EnvironmentSnapshot      `json:"environment"`
	Git                     GitSnapshot              `json:"git"`
	ProjectMemory           ProjectMemoryBundle      `json:"project_memory"`
	AutoMemory              AutoMemorySnapshot       `json:"auto_memory"`
	Rules                   []rules.Rule             `json:"rules"`
	Skills                  []skills.Skill           `json:"skills"`
	IntegrationInstructions []IntegrationInstruction `json:"integration_instructions,omitempty"`
	IntegrationDiagnostics  []IntegrationDiagnostic  `json:"integration_diagnostics,omitempty"`
	Sources                 []SourceSnapshot         `json:"sources"`
	ToolProfile             ToolProfile              `json:"tool_profile"`
	ToolCapabilities        *ToolCapabilities        `json:"tool_capabilities,omitempty"`
	AgentWorkflow           string                   `json:"agent_workflow"`
	InstructionsText        string                   `json:"instructions_text"`
	InstructionBytes        int                      `json:"instruction_bytes"`
	InstructionTruncated    bool                     `json:"instruction_truncated,omitempty"`
	InstructionBudget       []InstructionBlockBudget `json:"instruction_budget,omitempty"`
	ResponseMode            ResponseMode             `json:"response_mode,omitempty"`
	Manifest                *InstructionManifest     `json:"manifest,omitempty"`
	LoadedAt                time.Time                `json:"loaded_at"`
}
