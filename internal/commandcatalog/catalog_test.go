package commandcatalog

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
)

func fixture() []Command {
	unknown := Validation{State: ValidationUnknown, Reason: "custom Cobra Args callback"}
	runtime := Validation{State: ValidationRuntime, Reason: "workspace must be registered"}
	root := Command{
		ID: RootPath, Path: RootPath, Name: "cm", Visibility: Public, Classification: Namespace,
		Validation: Validation{State: ValidationStatic}, Arity: Arity{Validation: Validation{State: ValidationStatic}},
	}
	workspace := Command{
		ID: "workspace", Path: "workspace", ParentPath: RootPath, Name: "workspace",
		Visibility: Public, Classification: Namespace, Validation: unknown, Arity: Arity{Validation: unknown},
		Aliases: []string{"ws"},
	}
	show := Command{
		ID: "workspace show", Path: "workspace show", ParentPath: "workspace", Name: "show",
		Visibility: Public, Classification: Operation, Runnable: true,
		Operation: &OperationRef{ID: capability.WorkspaceShow, Kind: capability.KindQuery, Risk: capability.RiskNone,
			MCPTools: []string{"workspace_show", "workspace_list"}},
		Aliases:   []string{"view", "info"},
		Arguments: []Argument{{Index: 0, Name: "workspace_id", Validation: runtime}},
		Arity:     Arity{Validation: unknown}, Validation: runtime,
		Flags: []Flag{
			{Name: "verbose", Scope: FlagInherited, DefinedAt: RootPath, Type: "bool", Default: Value{State: ValueKnown, Literal: "false"}, ValueValidation: Validation{State: ValidationStatic}},
			{Name: "config-dir", Scope: FlagInherited, DefinedAt: RootPath, Type: "string", Default: Value{State: ValueDynamic, Reason: "CM_CONFIG_DIR environment override"}, ValueValidation: Validation{State: ValidationStatic}},
		},
	}
	return []Command{show, workspace, root}
}

func sealFixture(t *testing.T) Manifest {
	t.Helper()
	m, err := Seal(Source{Kind: "cobra", Path: "internal/cli/root.go:newRootCommand"}, fixture())
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestSealIsCanonicalDeterministicAndDoesNotMutateInput(t *testing.T) {
	a := fixture()
	sealed, err := Seal(Source{Kind: "cobra", Path: "internal/cli/root.go:newRootCommand"}, a)
	if err != nil {
		t.Fatal(err)
	}
	if a[0].Path != "workspace show" || a[0].Aliases[0] != "view" {
		t.Fatal("Seal reordered caller-owned data")
	}
	if sealed.Version != SchemaVersion || !strings.HasPrefix(sealed.Digest, "sha256:") {
		t.Fatalf("unexpected version or hash %d/%q", sealed.Version, sealed.Digest)
	}
	if sealed.Commands[0].Path != RootPath || sealed.Commands[2].Path != "workspace show" {
		t.Fatalf("commands are not ordered deterministically: %v", sealed.Commands)
	}
	if sealed.Commands[2].Aliases[0] != "info" {
		t.Fatalf("aliases were not ordered: %v", sealed.Commands[2].Aliases)
	}
	if err := Verify(sealed); err != nil {
		t.Fatalf("sealed manifest did not verify: %v", err)
	}
	other := fixture()
	other[0], other[2] = other[2], other[0]
	other[2].Aliases[0], other[2].Aliases[1] = other[2].Aliases[1], other[2].Aliases[0]
	b, err := Seal(sealed.Source, other)
	if err != nil {
		t.Fatal(err)
	}
	if sealed.Digest != b.Digest {
		t.Fatalf("source-equivalent catalogs had different hashes: %q != %q", sealed.Digest, b.Digest)
	}
}

func TestManifestJSONRoundTripAndTamperDetection(t *testing.T) {
	a := sealFixture(t)
	raw, err := json.Marshal(a)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Manifest
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if err := Verify(decoded); err != nil {
		t.Fatal(err)
	}
	decoded.Commands[2].Short = "something else"
	if err := Verify(decoded); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("unverified mutation accepted: %v", err)
	}
	decoded = a
	decoded.Version = 2
	if err := Verify(decoded); err == nil || !strings.Contains(err.Error(), "version") {
		t.Fatalf("unsupported schema version accepted: %v", err)
	}
}

func TestValueAndValidationCannotPretendRuntimeMetadataIsKnown(t *testing.T) {
	cases := []struct {
		name   string
		change func([]Command)
	}{
		{"empty validation", func(cs []Command) { cs[0].Validation = Validation{} }},
		{"unknown without reason", func(cs []Command) { cs[0].Validation = Validation{State: ValidationUnknown} }},
		{"runtime without reason", func(cs []Command) { cs[0].Validation = Validation{State: ValidationRuntime} }},
		{"dynamic default as literal", func(cs []Command) {
			cs[0].Flags[1].Default = Value{State: ValueDynamic, Literal: "secret", Reason: "environment"}
		}},
		{"unknown default without reason", func(cs []Command) { cs[0].Flags[1].Default = Value{State: ValueUnknown} }},
		{"secret default", func(cs []Command) {
			cs[0].Flags[1].Sensitive = true
			cs[0].Flags[1].Default = Value{State: ValueKnown, Literal: "token"}
		}},
		{"secret setting default", func(cs []Command) {
			cs[0].ScopedSettings = []ScopedSetting{{Key: "token", Sensitive: true, Default: Value{State: ValueKnown, Literal: "token"}}}
		}},
		{"hidden command", func(cs []Command) { cs[0].Visibility = Hidden }},
		{"missing capability", func(cs []Command) { cs[0].Operation = nil }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			commands := fixture()
			tc.change(commands)
			if _, err := Seal(Source{Kind: "cobra", Path: "root.go"}, commands); err == nil {
				t.Fatalf("invalid descriptor %q accepted", tc.name)
			}
		})
	}

	commands := fixture()
	commands[0].Flags[1].Sensitive = true
	commands[0].Flags[1].Default = Value{State: ValueRedacted, Reason: "managed secret"}
	m, err := Seal(Source{Kind: "cobra", Path: "root.go"}, commands)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(m)
	if err != nil || strings.Contains(string(b), "token-secret") {
		t.Fatalf("redacted descriptor exposes a secret: err=%v", err)
	}
}

func TestIndexLookupPaginationAndSeparateOperationIdentity(t *testing.T) {
	m := sealFixture(t)
	i, err := Open(m)
	if err != nil {
		t.Fatal(err)
	}
	if i.Version() != SchemaVersion || i.Digest() != m.Digest {
		t.Fatal("catalog identity changed")
	}
	item, ok := i.Lookup("workspace show")
	if !ok || item.Operation.ID != capability.WorkspaceShow || item.ID == string(item.Operation.ID) {
		t.Fatalf("command identity confused with operation identity: %v", item)
	}
	item.Aliases[0] = "corrupt"
	item.Operation.MCPTools[0] = "corrupt"
	item.Flags[0].Default.Literal = "corrupt"
	itemAgain, _ := i.Lookup("workspace show")
	if itemAgain.Aliases[0] == "corrupt" || itemAgain.Operation.MCPTools[0] == "corrupt" || itemAgain.Flags[0].Default.Literal == "corrupt" {
		t.Fatal("caller mutated the private catalog")
	}
	rows, total, err := i.List("workspace", 0, MaxPageSize+100)
	if err != nil || total != 2 || len(rows) != 2 || rows[0].Path != "workspace" {
		t.Fatalf("unexpected namespace listing: %v total=%d error=%v", rows, total, err)
	}
	page, total, err := i.List("", 1, 1)
	if err != nil || total != 3 || len(page) != 1 || page[0].Path != "workspace" {
		t.Fatalf("unexpected paginated listing: %v total=%d error=%v", page, total, err)
	}
	rows, total, err = i.ForOperation(capability.WorkspaceShow, 0, 3)
	if err != nil || total != 1 || len(rows) != 1 || rows[0].Path != "workspace show" {
		t.Fatalf("operation lookup: %v total=%d error=%v", rows, total, err)
	}
	if _, _, err = i.List("", -1, 20); err == nil {
		t.Fatal("negative offset accepted")
	}
	if _, _, err = i.ForOperation(capability.WorkspaceShow, 0, 0); err == nil {
		t.Fatal("zero limit accepted")
	}
	if _, ok := i.Lookup("workspace_show"); ok {
		t.Fatal("MCP tool name incorrectly resolved as CLI command")
	}
}

func TestIndexCapsPageSizeAndNeverSkipsOrDuplicates(t *testing.T) {
	commands := []Command{fixture()[2]} // root namespace
	for n := 0; n < 215; n++ {
		name := fmt.Sprintf("cmd-%03d", n)
		commands = append(commands, Command{
			ID: name, Path: name, ParentPath: RootPath, Name: name,
			Classification: Namespace, Visibility: Public,
			Validation: Validation{State: ValidationStatic},
			Arity:      Arity{Validation: Validation{State: ValidationStatic}},
		})
	}
	m, err := Seal(Source{Kind: "cobra", Path: "root.go"}, commands)
	if err != nil {
		t.Fatal(err)
	}
	i, err := Open(m)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for offset := 0; offset < len(commands); offset += MaxPageSize {
		page, total, err := i.List("", offset, 999)
		if err != nil || total != 216 || len(page) > MaxPageSize {
			t.Fatalf("page offset %d: total=%d size=%d error=%v", offset, total, len(page), err)
		}
		for _, item := range page {
			if seen[item.Path] {
				t.Fatalf("duplicate command %q at offset %d", item.Path, offset)
			}
			seen[item.Path] = true
		}
	}
	if len(seen) != len(commands) {
		t.Fatalf("pagination returned %d distinct commands, want %d", len(seen), len(commands))
	}
	if page, total, err := i.List("", 999999, 10); err != nil || total != 216 || len(page) != 0 {
		t.Fatalf("out-of-range listing: size=%d total=%d error=%v", len(page), total, err)
	}
}

func TestSealRejectsBrokenFlagConstraintReferences(t *testing.T) {
	tests := []struct {
		name       string
		constraint Constraint
	}{
		{"unknown member", Constraint{Kind: ConstraintMutuallyExclusive, Fields: []string{"verbose", "missing"}, Validation: Validation{State: ValidationStatic}}},
		{"duplicate member", Constraint{Kind: ConstraintOneOf, Fields: []string{"verbose", "verbose"}, Validation: Validation{State: ValidationStatic}}},
		{"unknown trigger", Constraint{Kind: ConstraintConditional, Condition: "missing=http", Fields: []string{"verbose"}, Validation: Validation{State: ValidationStatic}}},
		{"missing condition value", Constraint{Kind: ConstraintConditional, Condition: "verbose=", Fields: []string{"verbose"}, Validation: Validation{State: ValidationStatic}}},
		{"condition on unrelated kind", Constraint{Kind: ConstraintMutuallyExclusive, Condition: "verbose=true", Fields: []string{"verbose", "config-dir"}, Validation: Validation{State: ValidationStatic}}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			commands := fixture()
			commands[0].Constraints = []Constraint{tc.constraint}
			if _, err := Seal(Source{Kind: "cobra", Path: "root.go"}, commands); err == nil {
				t.Fatalf("invalid constraint %+v accepted", tc.constraint)
			}
		})
	}
}
