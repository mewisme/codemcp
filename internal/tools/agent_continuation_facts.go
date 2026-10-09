package tools

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

// completedManagedToolFacts stores bounded, server-observed metadata only.
// Never transfer caller commands, patch contents, stdout, credentials,
// approval payloads, or arbitrary result text into a retry bootstrap.
func completedManagedToolFacts(name string, args map[string]any, result Result) []string {
	if result.IsError || result.ResultType == "input_required" {
		return nil
	}
	facts := make([]string, 0, 3)
	addPath := func(path, operation string) {
		if safe := continuationFactPath(path); safe != "" && len(facts) < 4 {
			facts = append(facts, fmt.Sprintf("%s: %s", operation, safe))
		}
	}
	switch name {
	case "write_file", "write_file_base64", "edit_file", "multi_edit", "replace_regex",
		"delete_file", "create_directory", "delete_directory":
		if data, ok := structuredFactFields(result); ok && data["dry_run"] != true {
			if path, ok := data["path"].(string); ok {
				addPath(path, "changed path")
			}
		}
	case "move_file", "copy_file":
		if data, ok := structuredFactFields(result); ok {
			for _, field := range []string{"source", "destination"} {
				if path, ok := data[field].(string); ok {
					addPath(path, "changed path")
				}
			}
		}
	case "apply_patch":
		if data, ok := structuredFactFields(result); ok && data["dry_run"] != true {
			if path, ok := data["path"].(string); ok {
				addPath(path, "changed path")
			}
			if files, ok := data["files"].([]any); ok {
				for _, file := range files {
					entry, ok := file.(map[string]any)
					if !ok || entry["ok"] == false {
						continue
					}
					if path, ok := entry["path"].(string); ok {
						addPath(path, "changed path")
					}
				}
			}
		}
	case "run_command":
		if data, ok := structuredFactFields(result); ok {
			if code, ok := integerFact(data["exit_code"]); ok && code == 0 && data["timed_out"] != true {
				label := "command finished: exit_code=0"
				if command, ok := args["command"].(string); ok && knownValidationCommand(command) {
					label = "validation completed: exit_code=0"
				}
				facts = append(facts, label)
			}
		}
	case "start_process":
		if data, ok := structuredFactFields(result); ok {
			if id, ok := data["id"].(string); ok && safeProcessFactID(id) {
				facts = append(facts, "background process started: "+id)
			}
		}
	case "process_status":
		if data, ok := structuredFactFields(result); ok {
			if processes, ok := data["processes"].([]any); ok {
				for _, process := range processes {
					entry, ok := process.(map[string]any)
					if !ok {
						continue
					}
					id, ok := entry["id"].(string)
					if !ok || !safeProcessFactID(id) {
						continue
					}
					if running, ok := entry["running"].(bool); ok && !running {
						if code, ok := integerFact(entry["exit_code"]); ok {
							facts = append(facts, fmt.Sprintf("background process %s finished: exit_code=%d", id, code))
						}
					}
					if len(facts) >= 3 {
						break
					}
				}
			}
		}
	case "git_commit":
		facts = append(facts, "Git commit completed; verify current HEAD before continuing")
	}
	return facts
}

// Avoid usernames, arbitrary strings, hidden files, credentials, and
// unbounded or escaped paths. This is an intentionally conservative summary,
// not a substitute for fresh filesystem inspection.
var continuationFactPathPattern = regexp.MustCompile(`^[a-zA-Z0-9._/\\-]{1,160}$`)
var continuationProcessIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,90}$`)

func continuationFactPath(raw string) string {
	path := strings.TrimSpace(raw)
	// Results often carry absolute workspace-local paths. Report only the
	// basename rather than leaking host usernames or config roots.
	if filepath.IsAbs(path) {
		path = filepath.Base(path)
	}
	if !continuationFactPathPattern.MatchString(path) || filepath.IsAbs(path) ||
		strings.HasPrefix(path, ".") || strings.Contains(path, "..") {
		return ""
	}
	for _, segment := range strings.FieldsFunc(strings.ToLower(path), func(r rune) bool {
		return r == '/' || r == '\\' || r == '.' || r == '_' || r == '-'
	}) {
		switch segment {
		case "env", "secret", "secrets", "token", "password", "passwd", "credential", "credentials", "private", "key", "keys", "ssh", "pem", "p12":
			return ""
		}
	}
	return path
}

func safeProcessFactID(id string) bool {
	return continuationProcessIDPattern.MatchString(id) && !strings.Contains(strings.ToLower(id), "token")
}

func knownValidationCommand(command string) bool {
	command = strings.TrimSpace(command)
	// A compound shell command is not a trustworthy validation observation:
	// its exit code may belong to a later, unrelated operation.
	if strings.ContainsAny(command, "\n\r;&|><`$") {
		return false
	}
	for _, prefix := range []string{"go test ", "go vet ", "pnpm test", "pnpm exec vitest", "cargo test", "git diff --check", "npm test", "make test", "pytest "} {
		if strings.HasPrefix(command, prefix) {
			return true
		}
	}
	return false
}

func integerFact(value any) (int, bool) {
	switch number := value.(type) {
	case int:
		return number, true
	case float64:
		if number == float64(int(number)) {
			return int(number), true
		}
	case json.Number:
		if n, err := number.Int64(); err == nil {
			return int(n), true
		}
	}
	return 0, false
}

func structuredFactFields(result Result) (map[string]any, bool) {
	if result.StructuredContent == nil {
		return nil, false
	}
	if fields, ok := result.StructuredContent.(map[string]any); ok {
		return fields, true
	}
	encoded, err := json.Marshal(result.StructuredContent)
	if err != nil || len(encoded) > 1024*1024 {
		return nil, false
	}
	var fields map[string]any
	if json.Unmarshal(encoded, &fields) != nil {
		return nil, false
	}
	return fields, true
}
