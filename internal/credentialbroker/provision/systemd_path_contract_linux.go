//go:build linux

package provision

import (
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

func safeSystemdLiteralPath(path string) bool {
	if !canonicalOperatorPath(path) || !utf8.ValidString(path) || strings.ContainsRune(path, '%') {
		return false
	}
	for _, c := range path {
		if unicode.IsControl(c) || unicode.IsSpace(c) && c != ' ' {
			return false
		}
	}
	return true
}

// Source-only BindPaths entries use the same encoding and imply recursive mounts
// at the identical destination. This encoding is for unit files, not a shell.
func systemdPathList(paths []string) (string, error) {
	seen := make(map[string]bool, len(paths))
	words := make([]string, 0, len(paths))
	for _, path := range paths {
		if !safeSystemdLiteralPath(path) || seen[path] {
			return "", ErrUnsafePath
		}
		seen[path] = true
		word := path
		if strings.ContainsAny(path, " \"'$`;|&<>(){}[]*?!#") {
			word = "\"" + strings.ReplaceAll(path, "\"", "\\\"") + "\""
		}
		words = append(words, word)
	}
	value := strings.Join(words, " ")
	if len(value) > linuxSystemdOutputLimit {
		return "", ErrUnsafePath
	}
	return value, nil
}

func systemdPathListMatches(value, required string) bool {
	actual, ok := systemdPathWords(value, true)
	if !ok {
		return false
	}
	expected, ok := systemdPathWords(required, false)
	if !ok || len(actual) != len(expected) {
		return false
	}
	seen := make(map[string]bool, len(expected))
	for _, path := range expected {
		if !safeSystemdLiteralPath(path) || seen[path] {
			return false
		}
		seen[path] = true
	}
	for _, path := range actual {
		if !seen[path] {
			return false
		}
		delete(seen, path)
	}
	return len(seen) == 0
}

// systemctl prints BindPaths as raw source:destination[:rbind], unlike the
// quoted string arrays used by ReadWritePaths. Never unescape its raw paths.
// Independently validate the unit's colon-free paths: this lossy text cannot
// attest arbitrary D-Bus tuples with literal colons in their destinations.
func systemdBindPathsMatch(value, required string) bool {
	words, ok := systemdPathWords(required, false)
	if !ok || !safeSystemdPathText(value) {
		return false
	}
	expected := make(map[string]bool, len(words))
	for _, word := range words {
		parts := strings.Split(word, ":")
		if len(parts) > 3 || !safeSystemdLiteralPath(parts[0]) ||
			len(parts) > 1 && parts[1] != parts[0] {
			return false
		}
		recursive := true
		if len(parts) == 3 {
			switch parts[2] {
			case "rbind":
			case "norbind":
				recursive = false
			default:
				return false
			}
		}
		if _, duplicate := expected[parts[0]]; duplicate {
			return false
		}
		expected[parts[0]] = recursive
	}
	previousRecursive := true
	for value != "" {
		source, rest, found := strings.Cut(value, ":")
		if !found || !safeSystemdLiteralPath(source) || !strings.HasPrefix(rest, source) {
			return false
		}
		// Without :rbind, a space followed by / can belong to either the previous
		// destination or this source. The textual property cannot prove identity.
		if !previousRecursive && strings.Contains(source, " /") {
			return false
		}
		rest = rest[len(source):]
		recursive := false
		if tail, hasRecursive := strings.CutPrefix(rest, ":rbind"); hasRecursive {
			rest = tail
			recursive = true
		}
		want, exists := expected[source]
		if !exists || want != recursive {
			return false
		}
		delete(expected, source)
		if rest != "" {
			if !strings.HasPrefix(rest, " ") || len(rest) == 1 {
				return false
			}
			rest = rest[1:]
		}
		previousRecursive = recursive
		value = rest
	}
	return len(expected) == 0
}

func safeSystemdPathText(value string) bool {
	if len(value) > linuxSystemdOutputLimit || !utf8.ValidString(value) {
		return false
	}
	for _, c := range value {
		if unicode.IsControl(c) || unicode.IsSpace(c) && c != ' ' {
			return false
		}
	}
	return true
}

func systemdPathWords(value string, property bool) ([]string, bool) {
	if !safeSystemdPathText(value) {
		return nil, false
	}
	words := []string{}
	for i := 0; i < len(value); {
		if value[i] == ' ' {
			i++
			continue
		}
		var quote byte
		if value[i] == '\'' || value[i] == '"' {
			quote = value[i]
			i++
		}
		var word strings.Builder
		closed := quote == 0
		for i < len(value) {
			c := value[i]
			if quote != 0 && c == quote {
				i++
				closed = true
				break
			}
			if quote == 0 && c == ' ' {
				break
			}
			if quote == 0 && (c == '\'' || c == '"') {
				return nil, false
			}
			if c == '\\' {
				decoded, count, ok := systemdPathEscape(value[i+1:], property)
				if !ok {
					return nil, false
				}
				word.WriteString(decoded)
				i += count + 1
			} else {
				word.WriteByte(c)
				i++
			}
		}
		if !closed || word.Len() == 0 || i < len(value) && value[i] != ' ' {
			return nil, false
		}
		words = append(words, word.String())
	}
	return words, true
}

func systemdPathEscape(value string, property bool) (string, int, bool) {
	if value == "" {
		return "", 0, false
	}
	switch value[0] {
	case '\\', '"', '\'':
		return value[:1], 1, true
	case 's':
		return " ", 1, true
	case '$', '`':
		return value[:1], 1, property
	}
	count, base, prefix := 0, 16, 1
	switch value[0] {
	case 'x':
		count = 2
	case 'u':
		count = 4
	case 'U':
		count = 8
	default:
		if value[0] >= '0' && value[0] <= '7' {
			count, base, prefix = 3, 8, 0
		}
	}
	if count == 0 || len(value) < count+prefix {
		return "", 0, false
	}
	n, err := strconv.ParseUint(value[prefix:count+prefix], base, 32)
	if err != nil {
		return "", 0, false
	}
	if value[0] == 'x' || base == 8 {
		if n > 255 {
			return "", 0, false
		}
		return string([]byte{byte(n)}), count + prefix, true
	}
	if !utf8.ValidRune(rune(n)) {
		return "", 0, false
	}
	return string(rune(n)), count + prefix, true
}
