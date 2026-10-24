// Package localblocks provides deterministic, read-only analysis of local commands and test output.
package localblocks

import (
	"bytes"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

type Suggestion struct {
	Name       string
	Reason     string
	Equivalent string
}

var (
	ErrInvalidBudget  = errors.New("maxBytes must be positive")
	ErrBudgetTooSmall = errors.New("maxBytes is too small to report missing context")

	locationDiagnostic = regexp.MustCompile(`(?:^|[\t ])[^\t :]+\.(?:go|rs|py|js|jsx|ts|tsx|java|c|cc|cpp|h|hpp):[0-9]+(?::[0-9]+)?:`)
	errorDiagnostic    = regexp.MustCompile(`(?i)(?:^|[\t \[:])(?:error:|fatal:|fatal error:|panic:|assertionerror:|\[error\])`)
)

const MissingContextMarker = "[missing context: output omitted]"

// Suggest recognizes only simple read-only commands. Equivalents name CodeMCP tools,
// not executable shell commands; callers must validate any parameters themselves.
func Suggest(command string) []Suggestion {
	if len(command) > 4096 || strings.ContainsAny(command, "\r\n;&|<>$`\\\"'(){}#") {
		return nil
	}
	parts := strings.Fields(command)
	if len(parts) == 0 {
		return nil
	}
	for _, part := range parts[1:] {
		if strings.HasPrefix(part, "-") {
			return nil
		}
	}
	var suggestion Suggestion
	switch parts[0] {
	case "pwd":
		if len(parts) != 1 {
			return nil
		}
		suggestion = Suggestion{"workspace_status", "Inspect the registered workspace and shell cwd.", "workspace_status(workspace_id)"}
	case "ls":
		if len(parts) > 2 {
			return nil
		}
		suggestion = Suggestion{"list_directory", "List a workspace directory without a shell.", "list_directory(path)"}
	case "cat":
		if len(parts) != 2 {
			return nil
		}
		suggestion = Suggestion{"read_text_file", "Read a workspace text file without a shell.", "read_text_file(path)"}
	case "rg", "grep":
		if len(parts) < 2 || len(parts) > 3 {
			return nil
		}
		suggestion = Suggestion{"grep", "Search workspace file contents using the rooted grep tool; syntax can differ.", "grep(pattern, path)"}
	case "find":
		if len(parts) > 2 {
			return nil
		}
		suggestion = Suggestion{"directory_tree", "Inspect a bounded workspace directory tree without a shell.", "directory_tree(path)"}
	case "git":
		if len(parts) != 2 {
			return nil
		}
		switch parts[1] {
		case "status":
			suggestion = Suggestion{"git_status", "Read the Git working-tree status.", "git_status(workspace_id)"}
		case "diff":
			suggestion = Suggestion{"git_diff", "Read the unstaged Git diff.", "git_diff(workspace_id)"}
		case "log":
			suggestion = Suggestion{"git_log", "Read recent Git history.", "git_log(workspace_id)"}
		default:
			return nil
		}
	default:
		return nil
	}
	return []Suggestion{suggestion}
}

// SummarizeTestOutput retains original diagnostic lines and adjacent indented
// details. Omitted text is explicitly marked; no diagnostic is synthesized.
func SummarizeTestOutput(raw []byte, maxBytes int) (string, error) {
	if maxBytes <= 0 {
		return "", ErrInvalidBudget
	}
	if len(raw) <= maxBytes {
		return string(raw), nil
	}
	capacity, err := excerptCapacity(maxBytes)
	if err != nil {
		return "", err
	}
	var output strings.Builder
	selected := false
	inBlock := false
	for start := 0; start < len(raw); {
		end := nextLineEnd(raw, start)
		line := raw[start:end]
		marked := isDiagnostic(line)
		indented := len(line) > 0 && (line[0] == ' ' || line[0] == '\t')
		include := marked || (inBlock && indented)
		inBlock = (marked && isBlockStart(line)) || (inBlock && indented)
		if include {
			selected = true
			remaining := capacity - output.Len()
			if len(line) > remaining {
				if output.Len() == 0 {
					output.Write(safePrefix(line, remaining))
				}
				break
			}
			output.Write(line)
		}
		start = end
	}
	if !selected {
		output.Write(safePrefix(raw, capacity))
	}
	return appendMissingContext(output.String()), nil
}

// FirstError returns the first recognized diagnostic verbatim, including its
// immediately indented detail lines when present, or "" when none is found.
func FirstError(raw []byte, maxBytes int) (string, error) {
	if maxBytes <= 0 {
		return "", ErrInvalidBudget
	}
	for start := 0; start < len(raw); {
		end := nextLineEnd(raw, start)
		if isDiagnostic(raw[start:end]) {
			if isBlockStart(raw[start:end]) {
				for end < len(raw) && (raw[end] == ' ' || raw[end] == '\t') {
					end = nextLineEnd(raw, end)
				}
			}
			return boundedExcerpt(raw[start:end], maxBytes)
		}
		start = end
	}
	return "", nil
}

func isDiagnostic(line []byte) bool {
	trimmed := bytes.TrimSpace(line)
	return bytes.Equal(trimmed, []byte("FAIL")) ||
		bytes.HasPrefix(trimmed, []byte("FAIL\t")) ||
		bytes.HasPrefix(trimmed, []byte("FAIL ")) ||
		bytes.HasPrefix(trimmed, []byte("--- FAIL:")) ||
		bytes.HasPrefix(trimmed, []byte("=== FAIL")) ||
		bytes.HasPrefix(trimmed, []byte("FAILED ")) ||
		locationDiagnostic.Match(trimmed) || errorDiagnostic.Match(trimmed)
}

func isBlockStart(line []byte) bool {
	line = bytes.TrimSpace(line)
	return bytes.HasPrefix(line, []byte("--- FAIL:")) || bytes.HasPrefix(line, []byte("=== FAIL")) ||
		bytes.HasPrefix(line, []byte("panic:")) || bytes.HasPrefix(line, []byte("fatal error:"))
}

func nextLineEnd(raw []byte, start int) int {
	if newline := bytes.IndexByte(raw[start:], '\n'); newline >= 0 {
		return start + newline + 1
	}
	return len(raw)
}

func excerptCapacity(maxBytes int) (int, error) {
	if maxBytes < len(MissingContextMarker) {
		return 0, ErrBudgetTooSmall
	}
	if maxBytes == len(MissingContextMarker) {
		return 0, nil
	}
	return maxBytes - len(MissingContextMarker) - 1, nil
}

func boundedExcerpt(raw []byte, maxBytes int) (string, error) {
	if len(raw) <= maxBytes {
		return string(raw), nil
	}
	capacity, err := excerptCapacity(maxBytes)
	if err != nil {
		return "", err
	}
	return appendMissingContext(string(safePrefix(raw, capacity))), nil
}

func appendMissingContext(prefix string) string {
	if prefix == "" {
		return MissingContextMarker
	}
	if strings.HasSuffix(prefix, "\n") {
		return prefix + MissingContextMarker
	}
	return prefix + "\n" + MissingContextMarker
}

func safePrefix(raw []byte, limit int) []byte {
	if limit <= 0 {
		return nil
	}
	if limit >= len(raw) {
		return raw
	}
	for limit > 0 && !utf8.RuneStart(raw[limit]) {
		limit--
	}
	if limit > 0 && raw[limit-1] == '\r' && raw[limit] == '\n' {
		limit--
	}
	return raw[:limit]
}
