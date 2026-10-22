//go:build linux

package shell

import (
	"path/filepath"
	"strings"
)

// prioritizeSandboxCommandExecutables gives explicitly invoked tools a place
// ahead of opportunistic PATH mounts. It never executes or expands the shell
// source and only selects already discovered, validated executable paths.
func prioritizeSandboxCommandExecutables(files, command []string) []string {
	const maxSourceBytes = 16 * 1024
	const maxPriorityPaths = 96
	if len(files) == 0 || len(command) == 0 {
		return files
	}
	byName := make(map[string][]string)
	for _, path := range files {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path {
			continue
		}
		name := filepath.Base(path)
		if len(byName[name]) < 4 {
			byName[name] = append(byName[name], path)
		}
	}
	seen := make(map[string]bool)
	prioritized := make([]string, 0, maxPriorityPaths)
	add := func(path string) {
		if !seen[path] {
			seen[path] = true
			prioritized = append(prioritized, path)
		}
	}
	// Treat both executable argv and bounded shell-source words as candidates.
	// This supports `sh -c 'some-custom-tool ...'` and nested shell commands
	// without parsing or evaluating shell expansions and redirections.
	bytes := 0
	for _, argument := range command {
		if bytes >= maxSourceBytes || len(prioritized) >= maxPriorityPaths {
			break
		}
		if len(argument) > maxSourceBytes-bytes {
			argument = argument[:maxSourceBytes-bytes]
		}
		bytes += len(argument)
		for _, word := range sandboxCommandWords(argument) {
			name := filepath.Base(word)
			if name == "." || name == ".." {
				continue
			}
			for _, file := range byName[name] {
				add(file)
				if len(prioritized) >= maxPriorityPaths {
					break
				}
			}
			if len(prioritized) >= maxPriorityPaths {
				break
			}
		}
	}
	for _, path := range files {
		add(path)
	}
	return prioritized
}

func sandboxCommandWords(source string) []string {
	const maximumWords = 512
	words := make([]string, 0, 16)
	var word strings.Builder
	flush := func() {
		if word.Len() > 0 && len(words) < maximumWords {
			words = append(words, word.String())
		}
		word.Reset()
	}
	for _, char := range source {
		if len(words) >= maximumWords {
			break
		}
		switch {
		case char >= 'a' && char <= 'z', char >= 'A' && char <= 'Z', char >= '0' && char <= '9', char == '_', char == '-', char == '.', char == '+', char == '/', char == '@':
			word.WriteRune(char)
		default:
			flush()
		}
	}
	flush()
	return words
}
