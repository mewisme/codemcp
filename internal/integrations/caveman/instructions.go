package caveman

import (
	_ "embed"
	"regexp"
	"strings"
)

//go:embed instructions.md
var baseInstructions string

//go:embed ultracave.md
var ultracaveInstructions string

//go:embed megacave.md
var megacaveInstructions string

const compatibilityInstructions = `## Legacy intensity compatibility

The selected legacy intensity refines the corresponding upstream voice. Keep its core technical and safety rules.

| Mode | Intensity |
|------|-----------|
| **lite** | Keep articles and complete, clear sentences. Cut filler, not grammar. |
| **full** | Use compact caveman prose; short fragments when unambiguous. |
| **ultra** | Apply the ultracave voice: minimal words, exact payload, no invented abbreviations. |
| **wenyan-lite** | Use accessible semi-classical Chinese; keep meaning clear. |
| **wenyan-full** | Apply the megacave voice: concise classical Chinese with technical terms verbatim. |
| **wenyan-ultra** | Apply megacave with maximum safe shortening; retain all important negation, identifiers and facts. |

## Auto-Clarity

Switch to unambiguous full prose for security warnings, destructive actions and steps whose order matters. Restore selected brevity afterward. Never mutate files, memory or configuration merely to change voice.`

var (
	tableModePattern   = regexp.MustCompile(`^\|\s*\*\*(.+?)\*\*\s*\|`)
	exampleModePattern = regexp.MustCompile(`^-\s*([^:]+):\s*"`)
)

func Instructions(mode Mode) string {
	if mode == Off {
		return ""
	}

	body := baseInstructions
	switch mode {
	case Ultra:
		body = ultracaveInstructions
	case WenyanLite, WenyanFull, WenyanUltra:
		body = megacaveInstructions
	}

	body = strings.TrimSpace(filterInstructionsForMode(body, mode))
	compatibility := strings.TrimSpace(filterInstructionsForMode(compatibilityInstructions, mode))
	return "CAVEMAN MODE ACTIVE — level: " + string(mode) + "\n\n" + body + "\n\n" + compatibility
}

func filterInstructionsForMode(body string, mode Mode) string {
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	filtered := make([]string, 0, len(lines))
	for _, line := range lines {
		if match := tableModePattern.FindStringSubmatch(line); len(match) == 2 {
			if candidate, ok := NormalizeRuntimeMode(match[1]); ok && candidate != mode {
				continue
			}
		}
		if match := exampleModePattern.FindStringSubmatch(line); len(match) == 2 {
			if candidate, ok := NormalizeRuntimeMode(match[1]); ok && candidate != mode {
				continue
			}
		}
		filtered = append(filtered, line)
	}
	return strings.Join(filtered, "\n")
}
