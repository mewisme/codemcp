package cli

import (
	"fmt"
	"sort"
	"strings"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/cli/presentation"
)

type commandFindMatch struct {
	Path        string `json:"path"`
	Description string `json:"description"`
	Score       int    `json:"-"`
}

func findCommand() *cobra.Command {
	var limit int
	var asJSON bool
	cmd := &cobra.Command{Use: "find <query...>", Short: "Find CodeMCP commands by name or purpose", Args: cobra.MinimumNArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		if limit < 1 || limit > 100 {
			return fmt.Errorf("--limit must be between 1 and 100")
		}
		matches := findCLICommands(cmd.Root(), strings.Join(args, " "))
		if len(matches) > limit {
			matches = matches[:limit]
		}
		if asJSON {
			return writeResultJSON(cmd, matches)
		}
		p := commandPresenter(cmd)
		if len(matches) == 0 {
			p.StateSection(presentation.StatusInfo, "No matching commands. Try a command name, transport, or operation.")
			return nil
		}
		p.Section("Matching commands")
		fields := make([]presentation.Field, 0, len(matches))
		for _, match := range matches {
			fields = append(fields, presentation.Field{Label: "cm " + match.Path, Value: match.Description})
		}
		p.Fields(fields...)
		return nil
	}}
	cmd.Flags().IntVarP(&limit, "limit", "n", 15, "maximum number of matching commands (1-100)")
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}

func findCLICommands(root *cobra.Command, query string) []commandFindMatch {
	terms := strings.Fields(strings.ToLower(strings.TrimSpace(query)))
	if root == nil || len(terms) == 0 {
		return nil
	}
	var matches []commandFindMatch
	var walk func(*cobra.Command, string)
	walk = func(parent *cobra.Command, prefix string) {
		for _, child := range parent.Commands() {
			if child.Hidden || !child.IsAvailableCommand() {
				continue
			}
			path := strings.TrimSpace(prefix + " " + child.Name())
			search := strings.ToLower(strings.Join(append([]string{path, child.Short}, child.Aliases...), " "))
			score := 0
			for _, term := range terms {
				if !strings.Contains(search, term) {
					score = 0
					break
				}
				score += 1
				if strings.Contains(strings.ToLower(path), term) {
					score += 3
				}
			}
			if score > 0 {
				if strings.EqualFold(path, query) {
					score += 100
				} else if strings.HasPrefix(strings.ToLower(path), strings.ToLower(query)) {
					score += 20
				}
				matches = append(matches, commandFindMatch{Path: path, Description: child.Short, Score: score})
			}
			walk(child, path)
		}
	}
	walk(root, "")
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].Score != matches[j].Score {
			return matches[i].Score > matches[j].Score
		}
		return matches[i].Path < matches[j].Path
	})
	return matches
}
