package plan

import (
	"fmt"
	"html"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
	extensionast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
)

var (
	canonicalPhaseHeading = regexp.MustCompile(`^Phase (\S+): (.+)$`)
	canonicalTaskHeading  = regexp.MustCompile(`^Task (\S+): (.+)$`)
	canonicalGateHeading  = regexp.MustCompile(`^Acceptance (A[1-9][0-9]*): (.+)$`)
)

// Canonical detail keys are derived from immutable node identities. The same
// acceptance ID may be reused in different phase or terminal scopes.
func PlanDetailKey() string           { return "plan" }
func PhaseDetailKey(id string) string { return "phase:" + id }
func TaskDetailKey(id string) string  { return "task:" + id }
func PhaseAcceptanceDetailKey(phaseID, id string) string {
	return "phase:" + phaseID + ":acceptance:" + id
}
func TerminalAcceptanceDetailKey(id string) string { return "acceptance:" + id }

// ParseCanonicalDetails validates the Markdown structure against the ordered
// YAML tree. It uses Goldmark AST offsets, so fenced code and quoted headings
// cannot forge phase or task identity.
func ParseCanonicalDetails(tree PlanTree, markdown string) ([]V2DetailSection, string, error) {
	if len(markdown) > MaxPlanContentBytes || !utf8.ValidString(markdown) {
		return nil, "", validationError(ErrorTooLarge, "details", 0, "invalid or oversized Markdown details")
	}
	source := []byte(markdown)
	root := v2DetailsMarkdownParser.Parser().Parse(text.NewReader(source))
	type heading struct {
		label string
		level int
		start int
		line  int
	}
	var headings []heading
	var failure error
	err := ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		if _, quoted := node.(*ast.Blockquote); quoted {
			return ast.WalkSkipChildren, nil
		}
		if _, checkbox := node.(*extensionast.TaskCheckBox); checkbox {
			failure = validationError(ErrorInvalidChecklist, "details", 0, "execution progress belongs in the YAML task states, not Markdown checkboxes")
			return ast.WalkStop, nil
		}
		current, ok := node.(*ast.Heading)
		if !ok || current.Parent() != root {
			return ast.WalkContinue, nil
		}
		if len(headings) >= MaxV2DetailHeadings {
			failure = validationError(ErrorTooLarge, "details", 0, "too many Markdown headings")
			return ast.WalkStop, nil
		}
		start, line := v2HeadingStart(current, source)
		label := strings.TrimSpace(v2UnescapeHeading(html.UnescapeString(v2MarkdownInlineText(current, source))))
		headings = append(headings, heading{label: label, level: current.Level, start: start, line: line})
		return ast.WalkContinue, nil
	})
	if err != nil {
		return nil, "", err
	}
	if failure != nil {
		return nil, "", failure
	}
	if len(headings) == 0 || headings[0].level != 1 || headings[0].label != tree.Title {
		return nil, "", validationError(ErrorInvalidHeading, "details", 1, "first heading must match the plan title")
	}
	phaseTitles := make(map[string]string, len(tree.Phases))
	taskTitles := make(map[string]string)
	phaseGates := make(map[string]string)
	terminalGates := make(map[string]string)
	for _, phase := range tree.Phases {
		phaseTitles[phase.ID] = phase.Title
		for _, task := range phase.Tasks {
			taskTitles[task.ID] = task.Title
		}
		for _, gate := range phase.Acceptance {
			phaseGates[PhaseAcceptanceDetailKey(phase.ID, gate.ID)] = gate.Title
		}
	}
	for _, gate := range tree.Acceptance {
		terminalGates[TerminalAcceptanceDetailKey(gate.ID)] = gate.Title
	}
	seen := map[string]bool{}
	sections := make([]V2DetailSection, 0, len(headings))
	phaseID, final := "", false
	overview := ""
	for i, heading := range headings {
		key := ""
		switch {
		case heading.level == 1:
			if i != 0 {
				return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "multiple plan headings")
			}
			key = PlanDetailKey()
		case heading.level == 2:
			phaseID, final = "", false
			if heading.label == "Implementation order" || heading.label == "Ordered phases" {
				return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "execution order belongs in the ordered YAML tree")
			}
			if match := canonicalPhaseHeading.FindStringSubmatch(heading.label); match != nil {
				phaseID = match[1]
				if title, exists := phaseTitles[phaseID]; !exists || title != match[2] {
					return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "phase ID or title differs from YAML")
				}
				key = PhaseDetailKey(phaseID)
			} else if heading.label == "Final Acceptance" {
				final = true
			} else if heading.label == "Overview" {
				// Optional human-readable overview section.
			}
		case heading.level == 3:
			if match := canonicalTaskHeading.FindStringSubmatch(heading.label); match != nil {
				if phaseID == "" || !strings.HasPrefix(match[1], phaseID+".") || taskTitles[match[1]] != match[2] {
					return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "task ID or title differs from YAML phase")
				}
				key = TaskDetailKey(match[1])
			} else if match := canonicalGateHeading.FindStringSubmatch(heading.label); match != nil {
				if phaseID != "" {
					key = PhaseAcceptanceDetailKey(phaseID, match[1])
					if phaseGates[key] != match[2] {
						return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "phase acceptance differs from YAML")
					}
				} else if final {
					key = TerminalAcceptanceDetailKey(match[1])
					if terminalGates[key] != match[2] {
						return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "terminal acceptance differs from YAML")
					}
				} else {
					return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "acceptance heading is outside its scope")
				}
			}
		}
		if key != "" {
			if seen[key] {
				return nil, "", validationError(ErrorInvalidHeading, "details", heading.line, "duplicate plan node heading")
			}
			seen[key] = true
		}
		end := len(source)
		for next := i + 1; next < len(headings); next++ {
			if headings[next].level <= heading.level || (i == 0 && headings[next].level == 2) {
				end = headings[next].start
				break
			}
		}
		if key != "" {
			sections = append(sections, V2DetailSection{Ref: key, Heading: heading.label, Content: strings.TrimSpace(string(source[heading.start:end]))})
		}
		if i == 0 {
			overview = v2SectionBody(string(source[heading.start:end]))
		} else if heading.level == 2 && heading.label == "Overview" && overview == "" {
			overview = v2SectionBody(string(source[heading.start:end]))
		}
	}
	for id := range phaseTitles {
		if !seen[PhaseDetailKey(id)] {
			return nil, "", validationError(ErrorInvalidHeading, "details", 0, fmt.Sprintf("missing Markdown phase %s", id))
		}
	}
	for id := range taskTitles {
		if !seen[TaskDetailKey(id)] {
			return nil, "", validationError(ErrorInvalidHeading, "details", 0, fmt.Sprintf("missing Markdown task %s", id))
		}
	}
	for key := range phaseGates {
		if !seen[key] {
			return nil, "", validationError(ErrorInvalidHeading, "details", 0, fmt.Sprintf("missing Markdown %s", key))
		}
	}
	for key := range terminalGates {
		if !seen[key] {
			return nil, "", validationError(ErrorInvalidHeading, "details", 0, fmt.Sprintf("missing Markdown %s", key))
		}
	}
	if strings.TrimSpace(overview) == "" {
		return nil, "", validationError(ErrorInvalidFormat, "details", 0, "plan overview is required")
	}
	return sections, overview, nil
}
