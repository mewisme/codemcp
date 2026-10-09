// Package commandcatalog defines the read-only, versioned projection of the
// public cm CLI. Cobra and the canonical capability/config registries remain
// the authorities; this package must not import CLI, application, or tools.
package commandcatalog

import "go.mewis.me/codemcp/internal/capability"

// SchemaVersion is the initial version of the generated CLI descriptor.
// A schema version changes at a released compatibility boundary, not on each
// change to the Cobra command tree.
const SchemaVersion = 1

const RootPath = "<root>"

type Source struct {
	Kind             string `json:"kind"`                         // cobra
	Path             string `json:"path"`                         // e.g. internal/cli/root.go:newRootCommand
	Revision         string `json:"revision,omitempty"`           // build identity, if known
	ArgsSourceDigest string `json:"args_source_digest,omitempty"` // generator-time syntax fingerprint
}

// Manifest is a generated projection, NOT an editable command registry.
// Digest identifies the canonical JSON of all fields except Digest itself.
type Manifest struct {
	Version  int       `json:"version"`
	Source   Source    `json:"source"`
	Commands []Command `json:"commands"`
	Digest   string    `json:"digest"`
}

type Classification string

const (
	Namespace    Classification = "namespace"
	Operation    Classification = "operation"
	Presentation Classification = "presentation"
)

type Visibility string

const (
	Public Visibility = "public"
	Hidden Visibility = "hidden"
)

// ValidationState deliberately distinguishes a syntactic assertion from
// anything that must be checked by an application or live runtime.
type ValidationState string

const (
	ValidationStatic  ValidationState = "static"
	ValidationRuntime ValidationState = "requires_runtime_validation"
	ValidationUnknown ValidationState = "unknown"
)

type Validation struct {
	State  ValidationState `json:"state"`
	Reason string          `json:"reason,omitempty"`
}

// ValueState describes knowledge of a default or other CLI value; a missing
// literal is NOT interpreted as a known empty-string value unless State=known.
type ValueState string

const (
	ValueKnown    ValueState = "known"
	ValueDynamic  ValueState = "dynamic"
	ValueUnknown  ValueState = "unknown"
	ValueRedacted ValueState = "redacted"
)

type Value struct {
	State   ValueState `json:"state"`
	Literal string     `json:"literal,omitempty"`
	Reason  string     `json:"reason,omitempty"`
}

type FlagScope string

const (
	FlagLocal      FlagScope = "local"
	FlagPersistent FlagScope = "persistent"
	FlagInherited  FlagScope = "inherited"
)

type Flag struct {
	Name            string     `json:"name"`
	Shorthand       string     `json:"shorthand,omitempty"`
	Type            string     `json:"type"`
	Usage           string     `json:"usage,omitempty"`
	Scope           FlagScope  `json:"scope"`
	DefinedAt       string     `json:"defined_at,omitempty"`
	Required        bool       `json:"required"`
	Deprecated      string     `json:"deprecated,omitempty"`
	Hidden          bool       `json:"hidden,omitempty"`
	Sensitive       bool       `json:"sensitive,omitempty"`
	Changed         bool       `json:"changed,omitempty"`
	HasCompletion   bool       `json:"has_completion,omitempty"`
	Default         Value      `json:"default"`
	NoOptDefault    *Value     `json:"no_opt_default,omitempty"`
	AllowedValues   []string   `json:"allowed_values,omitempty"`
	ValueValidation Validation `json:"value_validation"`
}

type Argument struct {
	Index      int        `json:"index"`
	Name       string     `json:"name"`
	Optional   bool       `json:"optional"`
	Variadic   bool       `json:"variadic"`
	Validation Validation `json:"validation"`
}

// Arity.Max=-1 means unbounded. The numbers are meaningful only when
// Validation.State=static, otherwise an explicit reason is required.
type Arity struct {
	Min        int        `json:"min"`
	Max        int        `json:"max"`
	Validation Validation `json:"validation"`
}

type ConstraintKind string

const (
	ConstraintRequiredTogether  ConstraintKind = "required_together"
	ConstraintMutuallyExclusive ConstraintKind = "mutually_exclusive"
	ConstraintOneOf             ConstraintKind = "one_of"
	ConstraintConditional       ConstraintKind = "conditional_required"
	ConstraintRequires          ConstraintKind = "requires"
)

type Constraint struct {
	Kind       ConstraintKind `json:"kind"`
	Fields     []string       `json:"fields,omitempty"`
	Values     []string       `json:"values,omitempty"`
	Condition  string         `json:"condition,omitempty"`
	Validation Validation     `json:"validation"`
}

type ScopedSetting struct {
	Key       string   `json:"key"`
	Scope     string   `json:"scope,omitempty"`
	Kind      string   `json:"kind,omitempty"`
	Owner     string   `json:"owner,omitempty"`
	Domain    string   `json:"domain,omitempty"`
	Options   []string `json:"options,omitempty"`
	Readable  bool     `json:"readable,omitempty"`
	Writable  bool     `json:"writable,omitempty"`
	Virtual   bool     `json:"virtual,omitempty"`
	Derived   bool     `json:"derived,omitempty"`
	ValueRole string   `json:"value_role,omitempty"`
	Sensitive bool     `json:"sensitive,omitempty"`
	Default   Value    `json:"default"`
}

// OperationRef uses canonical capability types. The CLI path, operation ID,
// and names of any MCP tools are distinct identities and must never be
// treated as interchangeable or as grants to execute a command.
type OperationRef struct {
	ID            capability.ID                 `json:"id"`
	CanonicalPath string                        `json:"canonical_path,omitempty"`
	AcceptedPath  bool                          `json:"accepted_path,omitempty"`
	Owner         string                        `json:"owner,omitempty"`
	Kind          capability.Kind               `json:"kind,omitempty"`
	Audience      capability.Audience           `json:"audience,omitempty"`
	Authorization capability.AuthorizationClass `json:"authorization,omitempty"`
	Risk          capability.MutationRisk       `json:"risk,omitempty"`
	Confirmation  capability.ConfirmationPolicy `json:"confirmation"`
	Effects       capability.SemanticEffects    `json:"effects"`
	MCPTools      []string                      `json:"mcp_tools,omitempty"`
}

type Command struct {
	ID                    string          `json:"id"` // stable canonical CLI path, not operation ID
	Path                  string          `json:"path"`
	ParentPath            string          `json:"parent_path,omitempty"`
	Name                  string          `json:"name"`
	Use                   string          `json:"use,omitempty"`
	Aliases               []string        `json:"aliases,omitempty"`
	Short                 string          `json:"short,omitempty"`
	Long                  string          `json:"long,omitempty"`
	Examples              []string        `json:"examples,omitempty"`
	SemanticTerms         []string        `json:"semantic_terms,omitempty"`
	Classification        Classification  `json:"classification"`
	Visibility            Visibility      `json:"visibility"`
	Runnable              bool            `json:"runnable"`
	HasArgumentCompletion bool            `json:"has_argument_completion,omitempty"`
	HasOpaqueValidator    bool            `json:"has_opaque_validator,omitempty"`
	Deprecated            string          `json:"deprecated,omitempty"`
	PresentationRole      string          `json:"presentation_role,omitempty"`
	Operation             *OperationRef   `json:"operation,omitempty"`
	Arguments             []Argument      `json:"arguments,omitempty"`
	Arity                 Arity           `json:"arity"`
	Flags                 []Flag          `json:"flags,omitempty"`
	Constraints           []Constraint    `json:"constraints,omitempty"`
	ScopedSettings        []ScopedSetting `json:"scoped_settings,omitempty"`
	Validation            Validation      `json:"validation"`
}
