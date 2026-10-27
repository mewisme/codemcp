package presentation

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

const maxVisibleProtectedInputMask = 16

func protectedInputLine(prefix, label string, count, width int) string {
	limit := max(1, effectiveLayoutWidth(width)-1)
	if displayWidth(prefix) >= limit {
		return ansi.Cut(prefix, 0, limit)
	}
	remaining := limit - displayWidth(prefix)
	labelWidth := max(0, remaining-2)
	if count > 0 {
		labelWidth = max(0, labelWidth-min(8, max(1, remaining/3)))
	}
	if displayWidth(label) > labelWidth {
		if labelWidth > 1 {
			label = ansi.Cut(label, 0, labelWidth-1) + "…"
		} else {
			label = ansi.Cut(label, 0, labelWidth)
		}
	}
	line := prefix + label + ": "
	if displayWidth(line) > limit {
		return ansi.Cut(line, 0, limit)
	}
	available := limit - displayWidth(line)
	if count <= available && count <= maxVisibleProtectedInputMask {
		return line + strings.Repeat("*", count)
	}
	suffix := fmt.Sprintf("… (%d)", count)
	if displayWidth(suffix) > available {
		return line + ansi.Cut(suffix, 0, available)
	}
	return line + strings.Repeat("*", min(maxVisibleProtectedInputMask, available-displayWidth(suffix))) + suffix
}
