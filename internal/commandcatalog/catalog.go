package commandcatalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
)

const MaxPageSize = 100

// Seal builds a reproducibly ordered snapshot. It does not enumerate Cobra or
// inspect a running CLI; a CLI-owned generator supplies its source commands.
func Seal(source Source, commands []Command) (Manifest, error) {
	m := Manifest{Version: SchemaVersion, Source: source, Commands: commands}
	var err error
	m, err = canonicalize(m)
	if err != nil {
		return Manifest{}, err
	}
	if err = validateManifest(m); err != nil {
		return Manifest{}, err
	}
	m.Digest, err = digest(m)
	if err != nil {
		return Manifest{}, err
	}
	return m, nil
}

// Verify ensures this snapshot was sealed using the supported descriptor
// version and has not been altered since the CLI producer generated it.
func Verify(m Manifest) error {
	canonical, err := canonicalize(m)
	if err != nil {
		return err
	}
	if err := validateManifest(canonical); err != nil {
		return err
	}
	if m.Digest == "" {
		return errors.New("CLI catalog digest is missing")
	}
	want, err := digest(canonical)
	if err != nil {
		return err
	}
	if m.Digest != want {
		return fmt.Errorf("CLI catalog digest mismatch: got %q want %q", m.Digest, want)
	}
	return nil
}

func canonicalize(m Manifest) (Manifest, error) {
	// Round-tripping through JSON deep-copies nested slices and pointers and
	// makes sorting safe even when a caller later mutates its inputs.
	data, err := json.Marshal(m)
	if err != nil {
		return Manifest{}, fmt.Errorf("encode CLI descriptor: %w", err)
	}
	var result Manifest
	if err := json.Unmarshal(data, &result); err != nil {
		return Manifest{}, fmt.Errorf("decode CLI descriptor: %w", err)
	}
	sort.Slice(result.Commands, func(i, j int) bool { return result.Commands[i].Path < result.Commands[j].Path })
	for i := range result.Commands {
		c := &result.Commands[i]
		sort.Strings(c.Aliases)
		// Examples are an ordered walkthrough, not a set.
		sort.Strings(c.SemanticTerms)
		sort.Slice(c.Flags, func(i, j int) bool {
			if c.Flags[i].Name == c.Flags[j].Name {
				return c.Flags[i].Scope < c.Flags[j].Scope
			}
			return c.Flags[i].Name < c.Flags[j].Name
		})
		for j := range c.Flags {
			sort.Strings(c.Flags[j].AllowedValues)
		}
		sort.Slice(c.ScopedSettings, func(i, j int) bool { return c.ScopedSettings[i].Key < c.ScopedSettings[j].Key })
		for j := range c.ScopedSettings {
			sort.Strings(c.ScopedSettings[j].Options)
		}
		for j := range c.Constraints {
			sort.Strings(c.Constraints[j].Fields)
			sort.Strings(c.Constraints[j].Values)
		}
		sort.Slice(c.Constraints, func(i, j int) bool {
			left, right := c.Constraints[i], c.Constraints[j]
			if left.Kind != right.Kind {
				return left.Kind < right.Kind
			}
			if left.Condition != right.Condition {
				return left.Condition < right.Condition
			}
			if a, b := strings.Join(left.Fields, "\x00"), strings.Join(right.Fields, "\x00"); a != b {
				return a < b
			}
			if a, b := strings.Join(left.Values, "\x00"), strings.Join(right.Values, "\x00"); a != b {
				return a < b
			}
			if left.Validation.State != right.Validation.State {
				return left.Validation.State < right.Validation.State
			}
			return left.Validation.Reason < right.Validation.Reason
		})
		if c.Operation != nil {
			sort.Strings(c.Operation.MCPTools)
		}
	}
	return result, nil
}

func digest(m Manifest) (string, error) {
	m.Digest = ""
	data, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func validateManifest(m Manifest) error {
	if m.Version != SchemaVersion {
		return fmt.Errorf("unsupported CLI descriptor version %d (expected %d)", m.Version, SchemaVersion)
	}
	if m.Source.Kind != "cobra" || strings.TrimSpace(m.Source.Path) == "" {
		return errors.New("CLI descriptor requires the Cobra source and a source path")
	}
	seen := make(map[string]struct{}, len(m.Commands))
	for _, c := range m.Commands {
		if c.Path == "" || strings.Join(strings.Fields(c.Path), " ") != c.Path || c.ID != c.Path {
			return fmt.Errorf("invalid canonical CLI command identity %q (%q)", c.ID, c.Path)
		}
		if _, ok := seen[c.Path]; ok {
			return fmt.Errorf("duplicate CLI command path %q", c.Path)
		}
		seen[c.Path] = struct{}{}
		if c.Visibility != Public {
			return fmt.Errorf("CLI command %q is not public", c.Path)
		}
		if c.Classification != Namespace && c.Classification != Operation && c.Classification != Presentation {
			return fmt.Errorf("CLI command %q has invalid classification %q", c.Path, c.Classification)
		}
		if c.Classification == Operation && (c.Operation == nil || c.Operation.ID == "") {
			return fmt.Errorf("CLI operation %q lacks canonical capability ID", c.Path)
		}
		if c.Classification != Operation && c.Operation != nil {
			return fmt.Errorf("CLI command %q cannot claim a capability without operation classification", c.Path)
		}
		if c.Classification == Presentation && (!c.Runnable || c.PresentationRole == "") {
			return fmt.Errorf("CLI presentation %q has no runnable role", c.Path)
		}
		if c.Classification == Namespace && c.Runnable {
			return fmt.Errorf("CLI namespace %q cannot be runnable without a classification", c.Path)
		}
		if c.Classification == Operation && !c.Runnable {
			return fmt.Errorf("CLI operation %q must be runnable", c.Path)
		}
		aliasSeen := make(map[string]bool, len(c.Aliases))
		for _, alias := range c.Aliases {
			if alias == "" || strings.ContainsAny(alias, " \t\r\n") || alias == c.Name || aliasSeen[alias] {
				return fmt.Errorf("CLI command %q has duplicate or invalid alias %q", c.Path, alias)
			}
			aliasSeen[alias] = true
		}
		if c.Path == RootPath {
			if c.ParentPath != "" || c.Classification != Namespace {
				return errors.New("CLI root must be a parentless namespace")
			}
		} else {
			if c.ParentPath == "" || c.Name == "" || strings.ContainsAny(c.Name, " \t\r\n") {
				return fmt.Errorf("CLI command %q is missing a valid parent or name", c.Path)
			}
			parent := c.ParentPath
			if parent == RootPath {
				parent = ""
			}
			if expected := strings.TrimSpace(parent + " " + c.Name); expected != c.Path {
				return fmt.Errorf("CLI command path %q does not match parent/name %q", c.Path, expected)
			}
		}
		if err := validateValidation(c.Validation); err != nil {
			return fmt.Errorf("CLI command %q validation: %w", c.Path, err)
		}
		if err := validateValidation(c.Arity.Validation); err != nil {
			return fmt.Errorf("CLI command %q arity: %w", c.Path, err)
		}
		if c.Arity.Validation.State == ValidationStatic && (c.Arity.Min < 0 || c.Arity.Max < -1 || (c.Arity.Max != -1 && c.Arity.Min > c.Arity.Max)) {
			return fmt.Errorf("CLI command %q has invalid static argument range", c.Path)
		}
		for _, arg := range c.Arguments {
			if arg.Index < 0 || arg.Name == "" {
				return fmt.Errorf("CLI command %q has invalid positional argument", c.Path)
			}
			if err := validateValidation(arg.Validation); err != nil {
				return fmt.Errorf("CLI command %q argument %q: %w", c.Path, arg.Name, err)
			}
		}
		flags := make(map[string]bool, len(c.Flags))
		for _, f := range c.Flags {
			if f.Name == "" || f.Type == "" || (f.Scope != FlagLocal && f.Scope != FlagPersistent && f.Scope != FlagInherited) || flags[f.Name] {
				return fmt.Errorf("CLI command %q has duplicate or invalid flag %q", c.Path, f.Name)
			}
			flags[f.Name] = true
			if err := validateValue(f.Default, f.Sensitive); err != nil {
				return fmt.Errorf("CLI command %q flag %q default: %w", c.Path, f.Name, err)
			}
			if f.NoOptDefault != nil {
				if err := validateValue(*f.NoOptDefault, f.Sensitive); err != nil {
					return fmt.Errorf("CLI command %q flag %q no-opt default: %w", c.Path, f.Name, err)
				}
			}
			if err := validateValidation(f.ValueValidation); err != nil {
				return fmt.Errorf("CLI command %q flag %q: %w", c.Path, f.Name, err)
			}
		}
		for _, setting := range c.ScopedSettings {
			if setting.Key == "" {
				return fmt.Errorf("CLI command %q has empty setting key", c.Path)
			}
			if setting.Scope == "" || setting.Kind == "" || setting.Owner == "" {
				return fmt.Errorf("CLI command %q setting %q requires canonical section, kind and owner", c.Path, setting.Key)
			}
			if err := validateValue(setting.Default, setting.Sensitive); err != nil {
				return fmt.Errorf("CLI command %q setting %q: %w", c.Path, setting.Key, err)
			}
		}
		for _, constraint := range c.Constraints {
			switch constraint.Kind {
			case ConstraintRequiredTogether, ConstraintMutuallyExclusive, ConstraintOneOf, ConstraintConditional, ConstraintRequires:
			default:
				return fmt.Errorf("CLI command %q has an unknown constraint kind %q", c.Path, constraint.Kind)
			}
			if len(constraint.Fields) == 0 {
				return fmt.Errorf("CLI command %q has an empty constraint", c.Path)
			}
			knownFields := make(map[string]bool, len(constraint.Fields))
			for _, name := range constraint.Fields {
				if !flags[name] {
					return fmt.Errorf("CLI command %q constraint refers to unknown flag --%s", c.Path, name)
				}
				if knownFields[name] {
					return fmt.Errorf("CLI command %q constraint repeats flag --%s", c.Path, name)
				}
				knownFields[name] = true
			}
			if constraint.Kind == ConstraintConditional {
				key, value, ok := strings.Cut(constraint.Condition, "=")
				if !ok || !flags[key] || value == "" {
					return fmt.Errorf("CLI command %q has invalid conditional trigger %q", c.Path, constraint.Condition)
				}
			} else if constraint.Condition != "" {
				return fmt.Errorf("CLI command %q has unexpected constraint condition %q", c.Path, constraint.Condition)
			}
			if err := validateValidation(constraint.Validation); err != nil {
				return fmt.Errorf("CLI command %q constraint: %w", c.Path, err)
			}
		}
	}
	if _, ok := seen[RootPath]; !ok {
		return errors.New("public CLI descriptor is missing the root namespace")
	}
	for _, c := range m.Commands {
		if c.Path != RootPath {
			if _, ok := seen[c.ParentPath]; !ok {
				return fmt.Errorf("CLI command %q has unknown parent %q", c.Path, c.ParentPath)
			}
		}
	}
	return nil
}

func validateValidation(v Validation) error {
	switch v.State {
	case ValidationStatic:
		return nil
	case ValidationRuntime, ValidationUnknown:
		if strings.TrimSpace(v.Reason) != "" {
			return nil
		}
		return errors.New("unknown/runtime validation requires a reason")
	default:
		return fmt.Errorf("missing or invalid validation state %q", v.State)
	}
}

func validateValue(v Value, sensitive bool) error {
	switch v.State {
	case ValueKnown:
		if sensitive {
			return errors.New("sensitive values cannot contain known literals")
		}
		return nil
	case ValueDynamic, ValueUnknown, ValueRedacted:
		if v.Literal != "" || strings.TrimSpace(v.Reason) == "" {
			return errors.New("nonliteral values require a reason and must not contain a literal")
		}
		return nil
	default:
		return fmt.Errorf("missing or invalid value state %q", v.State)
	}
}

// Index is an immutable, private view of a sealed descriptor. It is not an
// execution router or a replacement for the canonical capability registry.
type Index struct {
	manifest    Manifest
	byPath      map[string]int
	byOperation map[capability.ID][]int
}

func Open(m Manifest) (*Index, error) {
	if err := Verify(m); err != nil {
		return nil, err
	}
	sorted, err := canonicalize(m)
	if err != nil {
		return nil, err
	}
	index := &Index{manifest: sorted, byPath: make(map[string]int, len(sorted.Commands)), byOperation: make(map[capability.ID][]int)}
	for pos, c := range sorted.Commands {
		index.byPath[c.Path] = pos
		if c.Operation != nil {
			index.byOperation[c.Operation.ID] = append(index.byOperation[c.Operation.ID], pos)
		}
	}
	return index, nil
}

func (i *Index) Digest() string { return i.manifest.Digest }
func (i *Index) Version() int   { return i.manifest.Version }

func (i *Index) Lookup(path string) (Command, bool) {
	pos, ok := i.byPath[path]
	if !ok {
		return Command{}, false
	}
	return cloneCommand(i.manifest.Commands[pos]), true
}

// List searches canonical paths only (including namespace descendants).
// A limit above MaxPageSize is capped; offset is a row offset, not an argv.
func (i *Index) List(prefix string, offset, limit int) ([]Command, int, error) {
	if offset < 0 || limit < 1 {
		return nil, 0, errors.New("CLI catalog offset must be nonnegative and limit positive")
	}
	if limit > MaxPageSize {
		limit = MaxPageSize
	}
	var result []Command
	total := 0
	for _, c := range i.manifest.Commands {
		if prefix != "" && c.Path != prefix && !strings.HasPrefix(c.Path, prefix+" ") {
			continue
		}
		if total >= offset && len(result) < limit {
			result = append(result, cloneCommand(c))
		}
		total++
	}
	return result, total, nil
}

// ForOperation indexes operation IDs separately from CLI paths. A single
// capability may legitimately have multiple CLI paths.
func (i *Index) ForOperation(id capability.ID, offset, limit int) ([]Command, int, error) {
	if offset < 0 || limit < 1 {
		return nil, 0, errors.New("CLI catalog offset must be nonnegative and limit positive")
	}
	if limit > MaxPageSize {
		limit = MaxPageSize
	}
	positions := i.byOperation[id]
	if offset >= len(positions) {
		return nil, len(positions), nil
	}
	end := offset + limit // offset < len(positions), so no overflow
	if end > len(positions) {
		end = len(positions)
	}
	result := make([]Command, 0, end-offset)
	for _, pos := range positions[offset:end] {
		result = append(result, cloneCommand(i.manifest.Commands[pos]))
	}
	return result, len(positions), nil
}

func cloneCommand(c Command) Command {
	data, _ := json.Marshal(c) // a validated manifest contains serializable DTOs only
	var copy Command
	_ = json.Unmarshal(data, &copy)
	return copy
}
