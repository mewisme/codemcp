package caveman

import (
	_ "embed"
	"strings"
)

//go:embed review.md
var reviewInstructions string

//go:embed commit.md
var commitInstructions string

//go:embed help.md
var helpInstructions string

func OneShotCommand(prompt string) (string, bool) {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(prompt)))
	if len(fields) == 0 {
		return "", false
	}
	if len(fields) == 2 && fields[0] == "caveman" && fields[1] == "help" {
		return "help", true
	}
	token := fields[0]
	if token[0] != '/' && token[0] != '@' && token[0] != '$' {
		return "", false
	}
	name := token[1:]
	for _, command := range []string{"help", "review", "commit"} {
		if name == "caveman-"+command || name == "caveman:"+command || name == "caveman:caveman-"+command {
			return command, true
		}
	}
	return "", false
}

func OneShotInstructions(command string) string {
	command = strings.ToLower(strings.TrimSpace(command))
	command = strings.TrimLeft(command, "/@$")
	command = strings.TrimPrefix(command, "caveman:")
	command = strings.TrimPrefix(command, "caveman-")
	switch command {
	case "help":
		return strings.TrimSpace(helpInstructions)
	case "review":
		return strings.TrimSpace(reviewInstructions)
	case "commit":
		return strings.TrimSpace(commitInstructions)
	default:
		return ""
	}
}
