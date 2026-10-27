package presentation

import (
	"bytes"
	"strings"
	"testing"
)

func TestProtectedInputNeverWrapsAcrossTerminalColumns(t *testing.T) {
	const label = "Cloudflare managed connector token"
	for _, mode := range []ResultMode{ModeHuman, ModePlain} {
		for _, sessionEnabled := range []bool{false, true} {
			var output bytes.Buffer
			capabilities := Capabilities{Width: 80, Unicode: true, Interactive: true, CursorControl: true}
			var presenter *Presenter
			if sessionEnabled {
				session := NewProgressSession(&output, mode, capabilities)
				presenter = session.Presenter()
			} else {
				presenter = New(&output, mode, capabilities)
			}
			widths := []int{80, 42, 21, 12, 44, 100}
			counts := []int{0, 5, 24, 240, 4000, 4001}
			for i, width := range widths {
				presenter.ProtectedInputWithWidth(label, counts[i], i == len(widths)-1, width)
			}
			rendered := strings.Split(output.String(), "\r\x1b[2K")
			if len(rendered)-1 != len(widths) {
				t.Fatalf("mode=%d session=%t redraw count=%d", mode, sessionEnabled, len(rendered)-1)
			}
			for i, item := range rendered[1:] {
				line := strings.TrimSuffix(item, "\n")
				if displayWidth(line) >= widths[i] {
					t.Fatalf("mode=%d session=%t redraw=%d width=%d limit=%d", mode, sessionEnabled, i, displayWidth(line), widths[i])
				}
				if strings.Contains(item, label) && widths[i] < len(label)+10 {
					t.Fatalf("mode=%d session=%t redraw=%d did not abbreviate long label", mode, sessionEnabled, i)
				}
				if strings.Contains(line, strings.Repeat("*", 80)) {
					t.Fatalf("mode=%d session=%t redraw=%d unbounded secret mask", mode, sessionEnabled, i)
				}
			}
			if !strings.Contains(output.String(), "(4001)") {
				t.Fatalf("mode=%d session=%t missing long secret length indicator", mode, sessionEnabled)
			}
		}
	}
}

func TestProtectedInputFitsNarrowAndColorizedTerminals(t *testing.T) {
	for _, width := range []int{1, 2, 5, 10, 30, 50} {
		line := protectedInputLine("\x1b[36m│\x1b[0m  ◇ ", "Cloudflare managed connector token", 9000, width)
		if displayWidth(line) >= width && width > 1 {
			t.Fatalf("line exceeded terminal width=%d actual=%d", width, displayWidth(line))
		}
		if strings.Contains(line, strings.Repeat("*", width)) {
			t.Fatalf("line with width %d contains excessive masks", width)
		}
	}
	if got := protectedInputLine("", "API key", 6, 80); got != "API key: ******" {
		t.Fatalf("short secret representation changed: %q", got)
	}
	if got := protectedInputLine("", "API key", 500, 400); strings.Count(got, "*") != maxVisibleProtectedInputMask || !strings.Contains(got, "(500)") {
		t.Fatalf("long secret mask was not bounded: %q", got)
	}
}
