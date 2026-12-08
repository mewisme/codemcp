package capability

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func isDesktopTestSourceName(name string) bool {
	return strings.HasSuffix(name, ".test.ts") || strings.HasSuffix(name, ".test.tsx") ||
		strings.HasSuffix(name, "_test.go")
}

// checkDesktopProductionSources requires every ';'-separated token to be a
// non-empty regular production source file inside the repository.
func checkDesktopProductionSources(root, evidence string) error {
	if strings.TrimSpace(evidence) == "" {
		return fmt.Errorf("live capability has no production source evidence")
	}
	for _, token := range strings.Split(evidence, ";") {
		token = strings.TrimSpace(token)
		if token == "" {
			return fmt.Errorf("empty production source evidence token in %q", evidence)
		}
		if isDesktopTestSourceName(token) {
			return fmt.Errorf("test file is not production source evidence: %s", token)
		}
		if err := checkDesktopEvidenceFile(root, token); err != nil {
			return err
		}
		info, err := os.Stat(filepath.Join(root, filepath.FromSlash(token)))
		if err != nil {
			return err
		}
		if info.Size() == 0 {
			return fmt.Errorf("production source evidence is empty: %s", token)
		}
	}
	return nil
}

// desktopRustCaseDeclared reports whether source declares an exact #[test] or
// #[tokio::test] function named name that is not ignored. Comments and string
// literals are blanked before scanning.
func desktopRustCaseDeclared(name string, source []byte) bool {
	text := string(desktopRustBlank(source))
	needle := "fn " + name
	for offset := 0; ; {
		index := strings.Index(text[offset:], needle)
		if index < 0 {
			return false
		}
		index += offset
		offset = index + len(needle)
		end := index + len(needle)
		if end < len(text) && desktopJSIdentifier(text[end]) {
			continue
		}
		if desktopRustAttributesAllowTest(text[:index]) {
			return true
		}
	}
}

// desktopRustAttributesAllowTest inspects the attribute block directly above a
// function declaration (before is everything preceding the `fn` keyword).
func desktopRustAttributesAllowTest(before string) bool {
	lines := strings.Split(before, "\n")
	isTest, ignored := false, false
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || line == "async" || line == "pub" || line == "pub(crate)" {
			continue
		}
		if !strings.HasPrefix(line, "#[") {
			break
		}
		switch {
		case line == "#[test]" || line == "#[tokio::test]" || strings.HasPrefix(line, "#[tokio::test("):
			isTest = true
		case strings.HasPrefix(line, "#[ignore"):
			ignored = true
		}
	}
	return isTest && !ignored
}

func desktopRustBlank(source []byte) []byte {
	out := make([]byte, len(source))
	copy(out, source)
	blank := func(from, to int) {
		for k := from; k < to && k < len(out); k++ {
			if out[k] != '\n' {
				out[k] = ' '
			}
		}
	}
	for i := 0; i < len(source); {
		switch {
		case source[i] == '/' && i+1 < len(source) && source[i+1] == '/':
			j := i
			for j < len(source) && source[j] != '\n' {
				j++
			}
			blank(i, j)
			i = j
		case source[i] == '/' && i+1 < len(source) && source[i+1] == '*':
			depth, j := 1, i+2
			for j < len(source) && depth > 0 {
				if source[j] == '/' && j+1 < len(source) && source[j+1] == '*' {
					depth++
					j += 2
				} else if source[j] == '*' && j+1 < len(source) && source[j+1] == '/' {
					depth--
					j += 2
				} else {
					j++
				}
			}
			blank(i, j)
			i = j
		case source[i] == '"':
			j := i + 1
			for j < len(source) && source[j] != '"' {
				if source[j] == '\\' {
					j++
				}
				j++
			}
			if j < len(source) {
				j++
			}
			blank(i+1, j-1)
			i = j
		default:
			i++
		}
	}
	return out
}
