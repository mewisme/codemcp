package tools

import (
	"strings"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

const cliRedacted = "[redacted]"

func cliSensitiveName(name string) bool {
	name = strings.ToLower(strings.ReplaceAll(name, "_", "-"))
	for _, part := range []string{"token", "secret", "password", "passwd", "credential", "api-key", "auth", "header", "env", "bearer", "cookie"} {
		if strings.Contains(name, part) {
			return true
		}
	}
	return false
}

func cliMaskValue(value string) string {
	if value == "" {
		return value
	}
	if strings.Contains(strings.ToLower(value), "bearer ") {
		return cliRedacted
	}
	return value
}

func cliSanitizeArgv(argv []string, cmd *commandcatalog.Command) []string {
	out := make([]string, 0, len(argv))
	known := map[string]bool{}
	if cmd != nil {
		for _, flag := range cmd.Flags {
			known[flag.Name] = flag.Sensitive || cliSensitiveName(flag.Name)
		}
	}
	redactNext := false
	for _, token := range argv {
		if redactNext {
			out = append(out, cliRedacted)
			redactNext = false
			continue
		}
		if strings.HasPrefix(token, "--") {
			key, value, inline := strings.Cut(strings.TrimPrefix(token, "--"), "=")
			sensitive := known[key] || cliSensitiveName(key)
			if sensitive {
				if inline {
					out = append(out, "--"+key+"="+cliRedacted)
				} else {
					out = append(out, token)
					redactNext = true
				}
				continue
			}
			if inline {
				out = append(out, "--"+key+"="+cliMaskValue(value))
				continue
			}
		}
		if key, _, ok := strings.Cut(token, "="); ok && cliSensitiveName(key) {
			out = append(out, key+"="+cliRedacted)
			continue
		}
		out = append(out, cliMaskValue(token))
	}
	return out
}
