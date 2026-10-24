package ponytail

import (
	_ "embed"
	"strings"
)

//go:embed audit.md
var auditInstructions string

//go:embed debt.md
var debtInstructions string

//go:embed gain.md
var gainInstructions string

//go:embed help.md
var helpInstructions string

func OneShotInstructions(command string) string {
	command = strings.TrimSpace(strings.ToLower(command))
	command = strings.TrimLeft(command, "/@$")
	command = strings.TrimPrefix(command, "ponytail:")
	switch command {
	case "ponytail-audit":
		return strings.TrimSpace(auditInstructions)
	case "ponytail-debt":
		return strings.TrimSpace(debtInstructions)
	case "ponytail-gain":
		return strings.TrimSpace(gainInstructions)
	case "ponytail-help":
		return strings.TrimSpace(helpInstructions)
	default:
		return ""
	}
}
