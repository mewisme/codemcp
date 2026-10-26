package presentation

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestPresenterRepresentativeHumanUnicode(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 80, Unicode: true, Color: false})
	p.Intro("CodeMCP status")
	p.Section("Runtime")
	p.Fields(
		Field{Label: "status", Value: "running"},
		Field{Label: "pid", Value: 4242},
	)
	p.Status(StatusSuccess, "Ready")
	p.Spacer()
	p.Subsection("Loopback")
	p.NestedFields(Field{Label: "mcp http", Value: "http://127.0.0.1:37421/mcp"})
	p.List("alpha", "beta")
	p.Rows([]string{"Name", "State"}, Row{"one", "ready"}, Row{"two", "offline"})
	p.Note("Hint", "Use cm status --json for machine output.")
	p.Outro("Done")

	got := output.String()
	for _, want := range []string{
		"┌  CodeMCP status",
		"│  ▸ Runtime",
		"│  status — running",
		"✓  Ready",
		"│  └─ Loopback",
		"│  │  mcp http — http://127.0.0.1:37421/mcp",
		"│  ├─ alpha",
		"│  └─ beta",
		"│  Name  State",
		"│  one   ready",
		"│  · Hint",
		"└  Done",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("output missing %q:\n%s", want, got)
		}
	}
	if strings.ContainsRune(got, 'ℹ') {
		t.Fatalf("rich presenter emitted information-source glyph: %q", got)
	}
	if strings.Contains(got, "\x1b[") {
		t.Fatalf("plain-color human output contains ANSI: %q", got)
	}
}

func TestPresenterRailHierarchyGolden(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true, Color: false})
	p.Frame("CodeMCP status")
	p.Section("Runtime")
	p.Fields(
		Field{Label: "pid", Value: 4242},
		Field{Label: "session", Value: "run_abcd"},
	)
	p.Spacer()
	p.StateSection(StatusInactive, "Tunnel")
	p.ChildState(StatusInactive, "OpenAI Secure MCP Tunnel", "disabled")
	p.FrameEnd("Status complete")

	want := "┌  CodeMCP status\n" +
		"│\n" +
		"│  ▸ Runtime\n" +
		"│\n" +
		"│  pid — 4242\n" +
		"│  session — run_abcd\n" +
		"│\n" +
		"·  Tunnel\n" +
		"│\n" +
		"│  · OpenAI Secure MCP Tunnel — disabled\n" +
		"│\n" +
		"└  Status complete\n"
	if got := output.String(); got != want {
		t.Fatalf("rail hierarchy mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterRowsUseCanonicalBareTable(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true, Color: false})
	p.Frame("Workspaces")
	p.Section("Registered 2 workspaces")
	p.Rows(
		[]string{"ID", "Status", "Root"},
		Row{"ws_alpha", "ready", "/work/a"},
		Row{"ws_beta", "ready", "/work/b"},
	)
	p.FrameEnd("Done")

	want := "┌  Workspaces\n" +
		"│\n" +
		"│  ▸ Registered 2 workspaces\n" +
		"│\n" +
		"│  ID        Status  Root   \n" +
		"│  ws_alpha  ready   /work/a\n" +
		"│  ws_beta   ready   /work/b\n" +
		"│\n" +
		"└  Done\n"
	if got := output.String(); got != want {
		t.Fatalf("collection rail mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterTopLevelBlocksHaveExactlyOneGap(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true, Color: false})
	p.Frame("Initialize CodeMCP")
	p.Status(StatusSuccess, "CodeMCP initialized")
	p.Spacer()
	p.Spacer()
	p.Section("Configuration")
	p.Fields(Field{Label: "config", Value: "/tmp/config.json"})
	p.FrameEnd("Done")

	want := "┌  Initialize CodeMCP\n" +
		"│\n" +
		"✓  CodeMCP initialized\n" +
		"│\n" +
		"│  ▸ Configuration\n" +
		"│\n" +
		"│  config — /tmp/config.json\n" +
		"│\n" +
		"└  Done\n"
	if got := output.String(); got != want {
		t.Fatalf("global block spacing mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterEntitySubsectionKeepsNestedFieldsContiguous(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true, Color: false})
	p.Frame("Managed tunnel")
	p.Section("Managed tunnel loaded")
	p.Subsection("tunnel_demo")
	p.NestedFields(
		Field{Label: "name", Value: "Demo"},
		Field{Label: "enabled", Value: true},
	)
	p.FrameEnd("Done")

	want := "┌  Managed tunnel\n" +
		"│\n" +
		"│  ▸ Managed tunnel loaded\n" +
		"│\n" +
		"│  └─ tunnel_demo\n" +
		"│  │  name — Demo\n" +
		"│  │  enabled — true\n" +
		"│\n" +
		"└  Done\n"
	if got := output.String(); got != want {
		t.Fatalf("entity subsection spacing mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterNestedFieldGroupAddsOneHierarchyLevel(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true, Color: false})
	p.Frame("Tunnel")
	p.ChildState(StatusSuccess, "OpenAI Secure MCP Tunnel", "connected")
	p.NestedFields(Field{Label: "id", Value: "tunnel_demo"})
	p.NestedFieldGroup("scope",
		Field{Label: "organization", Value: "org_demo"},
		Field{Label: "workspace", Value: "ws_demo"},
	)
	p.FrameEnd("Done")

	for _, want := range []string{
		"│  ✓ OpenAI Secure MCP Tunnel — connected",
		"│  │  id — tunnel_demo",
		"│  │  scope",
		"│  │  │  organization — org_demo",
		"│  │  │  workspace — ws_demo",
	} {
		if !strings.Contains(output.String(), want) {
			t.Fatalf("nested field group missing %q:\n%s", want, output.String())
		}
	}
}

func TestPresenterStructuredFieldLinesPreserveHierarchyAndOrder(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true})
	p.Fields(
		Field{Label: "commands", Value: []string{"cm transport http auth disable", "", "cm auth mcp create; retry"}},
		Field{Label: "status", Value: "ready"},
	)
	p.NestedFields(Field{Label: "diagnostics", Value: []string{"first cause", "second cause"}})
	p.NestedFieldGroup("recovery", Field{Label: "next", Value: []string{"cm config set example=value"}})

	want := "│  commands\n" +
		"│    cm transport http auth disable\n" +
		"│    \n" +
		"│    cm auth mcp create; retry\n" +
		"│  status — ready\n" +
		"│  │  diagnostics\n" +
		"│  │    first cause\n" +
		"│  │    second cause\n" +
		"│  │  recovery\n" +
		"│  │  │  next\n" +
		"│  │  │    cm config set example=value\n"
	if got := output.String(); got != want {
		t.Fatalf("structured lines mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterStructuredFieldLinesPlainAndEmpty(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModePlain, Capabilities{Width: 80, Unicode: false})
	p.Fields(
		Field{Label: "steps", Value: []string{"first; second", "", "third"}},
		Field{Label: "count", Value: 2},
		Field{Label: "empty", Value: []string(nil)},
	)
	p.NestedFields(Field{Label: "details", Value: []string{"nested one", "nested two"}})
	p.NestedFieldGroup("group", Field{Label: "next", Value: []string{"cm status --json"}})

	want := "  steps\n" +
		"    first; second\n" +
		"    \n" +
		"    third\n" +
		"  count  2\n" +
		"  empty\n" +
		"    details\n" +
		"      nested one\n" +
		"      nested two\n" +
		"    group\n" +
		"      next\n" +
		"        cm status --json\n"
	if got := output.String(); got != want {
		t.Fatalf("plain structured lines mismatch:\nwant=%q\ngot =%q", want, got)
	}
}

func TestPresenterStructuredFieldLinesWrapUnicodeAndANSI(t *testing.T) {
	for _, mode := range []ResultMode{ModeHuman, ModePlain} {
		var output bytes.Buffer
		p := New(&output, mode, Capabilities{Width: 19, Unicode: true, Color: true})
		p.Fields(Field{Label: "長い説明項目", Value: []string{"東京東京東京東京東京", "\x1b[31mresponse error; try again\x1b[0m"}})
		p.NestedFields(Field{Label: "retry", Value: []string{"cm config set some-long-flag=true"}})
		p.NestedFieldGroup("group", Field{Label: "next", Value: []string{"retry in console"}})
		got := output.String()
		assertDisplayLinesFit(t, got, 19)
		if !strings.Contains(got, "東京") || !strings.Contains(got, "\x1b[31m") || strings.Contains(got, "[東京") {
			t.Fatalf("mode %d lost Unicode or ANSI content: %q", mode, got)
		}
	}
}

func TestPresenterFieldsStayInlineUntilContentExceedsRemainingWidth(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 40, Unicode: true})
	p.Fields(
		Field{Label: "id", Value: "short"},
		Field{Label: "source", Value: "compact-value"},
		Field{Label: "extremely-long-label-that-does-not-control-indent", Value: "a long value that wraps inside the frame correctly"},
	)
	got := output.String()
	for _, want := range []string{
		"│  id — short",
		"│  source — compact-value",
		"│  extremely-long-label-that-does-not-\n│    control-indent",
		"│    a long value that wraps inside the\n│    frame correctly",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("fixed field indentation missing %q: %q", want, got)
		}
	}
	assertDisplayLinesFit(t, got, 40)
}

func TestPresenterLongHumanPrimitivesRespectFrameWidth(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 30, Unicode: true})
	p.Frame("A very long workflow title that must stay bounded")
	p.Section("A long section heading that wraps")
	p.Status(StatusWarning, "A warning message that stays inside the terminal width")
	p.ChildStatus(StatusInfo, "A nested status message that wraps safely")
	p.Note("Long note title", "A note body with a-super-long-unbreakable-token-1234567890 and more words.")
	p.FrameEnd("A long completion message that also wraps")
	assertDisplayLinesFit(t, output.String(), 30)
	for _, want := range []string{"┌  A very long workflow", "│  ▸ A long section", "│  · Long note title", "└  A long completion"} {
		if !strings.Contains(output.String(), want) {
			t.Fatalf("wrapped output missing %q: %q", want, output.String())
		}
	}
}

func TestPresenterWideUnicodeUsesDisplayWidth(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 18, Unicode: true})
	p.Fields(Field{Label: "名称", Value: "東京東京東京東京東京"})
	p.Table([]string{"名称", "状態"}, []Row{{"東京", "準備完了"}}, TableOptions{Border: TableOutline, Layout: TableFitContent, Depth: 1})
	assertDisplayLinesFit(t, output.String(), 18)
}

func TestPresenterRichPaletteLocalizesColorToStructureAndStateTokens(t *testing.T) {
	var output bytes.Buffer
	caps := Capabilities{Width: 100, Unicode: true, Color: true}
	p := New(&output, ModeHuman, caps)
	p.Frame("CodeMCP status")
	p.Status(StatusSuccess, "CodeMCP is running")
	p.Spacer()
	p.Section("Runtime")
	p.Fields(Field{Label: "pid", Value: 4242})
	p.Spacer()
	p.StateSection(StatusInactive, "Tunnel")
	p.ChildState(StatusInactive, "OpenAI Secure MCP Tunnel", "disabled")
	p.FrameEnd("Status complete")

	theme := NewTheme(caps)
	text := output.String()
	for _, expected := range []string{
		theme.Render(RoleRail, "┌") + "  " + theme.Render(RoleHeading, "CodeMCP status"),
		theme.Render(RoleSuccess, "✓") + "  CodeMCP is running",
		theme.Render(RoleRail, "│") + "  " + theme.Render(RoleStructure, "▸") + " " + theme.Render(RoleHeading, "Runtime"),
		theme.Render(RoleRail, "│") + "  " + theme.Render(RoleLabel, "pid"),
		theme.Render(RoleMuted, "·") + "  " + theme.Render(RoleHeading, "Tunnel"),
		theme.Render(RoleRail, "└") + "  Status complete",
	} {
		if !strings.Contains(text, expected) {
			t.Fatalf("rich palette missing %q: %q", expected, text)
		}
	}
	for _, forbidden := range []string{
		theme.Render(RoleActive, "┌"),
		theme.Render(RoleActive, "Runtime"),
		theme.Render(RoleStructure, "Runtime"),
		theme.Render(RoleSuccess, "CodeMCP is running"),
		theme.Render(RoleActive, "pid"),
	} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("rich palette leaked role %q into settled text: %q", forbidden, text)
		}
	}
}

func TestInactiveSemanticStateDoesNotReuseProgressGlyphs(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 100, Unicode: true})
	p.StateSection(StatusInactive, "Disabled")
	p.ChildState(StatusInactive, "Optional integration", "disabled")
	text := output.String()
	if strings.Contains(text, "◆") || strings.Contains(text, "◇") {
		t.Fatalf("inactive semantic state reused progress glyphs: %q", text)
	}
	for _, want := range []string{"·  Disabled", "│  · Optional integration — disabled"} {
		if !strings.Contains(text, want) {
			t.Fatalf("inactive semantic state missing %q: %q", want, text)
		}
	}
}

func TestPresenterSeparatorFollowsGlyphCapabilities(t *testing.T) {
	unicode := New(io.Discard, ModeHuman, Capabilities{Unicode: true})
	ascii := New(io.Discard, ModeHuman, Capabilities{Unicode: false})
	if unicode.Separator() != UnicodeGlyphs.Separator || ascii.Separator() != ASCIIGlyphs.Separator {
		t.Fatalf("separators unicode=%q ascii=%q", unicode.Separator(), ascii.Separator())
	}
}

func TestPresenterRepresentativeHumanASCII(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 60, Unicode: false, Color: false})
	p.Status(StatusSuccess, "Ready")
	p.Status(StatusError, "Failed")
	p.List("item")

	got := output.String()
	for _, want := range []string{"[OK]  Ready", "[ERR]  Failed", "|  `- item"} {
		if !strings.Contains(got, want) {
			t.Fatalf("ASCII output missing %q: %q", want, got)
		}
	}
	for _, r := range got {
		if r > 0x7f {
			t.Fatalf("ASCII presenter emitted non-ASCII rune %q in %q", r, got)
		}
	}
}

func TestPresenterPlainIsDeterministicAndWidthAware(t *testing.T) {
	var first, second bytes.Buffer
	caps := Capabilities{Width: 24, Unicode: false, Color: false}
	render := func(out *bytes.Buffer) {
		p := New(out, ModePlain, caps)
		p.Section("Runtime")
		p.Fields(Field{Label: "very-long-label", Value: "critical-value-that-must-not-be-truncated"})
		p.Rows([]string{"Name", "Description"}, Row{"alpha", "a very long description"})
	}
	render(&first)
	render(&second)
	if first.String() != second.String() {
		t.Fatalf("plain output unstable:\nfirst=%q\nsecond=%q", first.String(), second.String())
	}
	if !strings.Contains(first.String(), "critical-value-that-must-not-be-truncated") {
		t.Fatalf("critical value was truncated: %q", first.String())
	}
	if strings.Contains(first.String(), "\x1b[") {
		t.Fatalf("plain output contains ANSI: %q", first.String())
	}
}

func TestPresenterMarkdownUsesInjectedCapabilitiesAndSinkBookkeeping(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeHuman, Capabilities{Width: 28, Color: false, Unicode: true})
	p.Frame("Docs")
	if err := p.Markdown("# Heading\n\nA paragraph with enough text to wrap across multiple physical lines."); err != nil {
		t.Fatal(err)
	}
	p.FrameEnd("Done")
	got := output.String()
	if !strings.Contains(got, "Heading") || strings.Contains(got, "\x1b[") {
		t.Fatalf("markdown output=%q", got)
	}
	assertDisplayLinesFit(t, got, 28)
}

func TestPresenterCapturesFirstWriteError(t *testing.T) {
	first := errors.New("first write failed")
	writer := &failingWriter{err: first}
	p := New(writer, ModeHuman, Capabilities{Width: 80, Unicode: true})
	p.Frame("Failure")
	p.Section("Still attempted")
	if !errors.Is(p.Err(), first) {
		t.Fatalf("presenter err=%v want=%v", p.Err(), first)
	}
}

func TestPresenterJSONModeIsSilent(t *testing.T) {
	var output bytes.Buffer
	p := New(&output, ModeJSON, Capabilities{Width: 80, Unicode: true, Color: true})
	p.Intro("ignored")
	p.Frame("ignored")
	p.Section("ignored")
	p.StateSection(StatusInactive, "ignored")
	p.Status(StatusSuccess, "ignored")
	p.ChildStatus(StatusWarning, "ignored")
	p.ChildState(StatusInactive, "ignored", "ignored")
	p.Fields(Field{Label: "ignored", Value: "ignored"})
	p.Fields(Field{Label: "ignored", Value: []string{"one", "two"}})
	p.NestedFields(Field{Label: "ignored", Value: []string{"one", "two"}})
	p.NestedFieldGroup("ignored", Field{Label: "ignored", Value: []string{"one", "two"}})
	p.List("ignored")
	p.Rows([]string{"ignored"}, Row{"ignored"})
	p.Note("ignored", "ignored")
	p.FrameEnd("ignored")
	if err := p.Markdown("ignored"); err != nil {
		t.Fatal(err)
	}
	if output.Len() != 0 {
		t.Fatalf("JSON presenter wrote human output: %q", output.String())
	}
}

type failingWriter struct {
	err error
}

func (writer *failingWriter) Write([]byte) (int, error) {
	return 0, writer.err
}

func assertDisplayLinesFit(t *testing.T, value string, width int) {
	t.Helper()
	for index, line := range strings.Split(strings.TrimSuffix(value, "\n"), "\n") {
		if got := ansi.StringWidth(line); got > width {
			t.Fatalf("line %d width=%d want <=%d: %q", index, got, width, line)
		}
	}
}
