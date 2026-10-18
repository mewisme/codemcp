package plan

import (
	"bytes"
	"fmt"
	"html"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	extensionast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
	"golang.org/x/text/unicode/norm"
)

const MaxV2DetailHeadings = 4096

var (
	v2DetailsMarkdownParser = goldmark.New(goldmark.WithExtensions(extension.GFM))
	v2HeadingReference      = regexp.MustCompile(`\s+\{#([a-z0-9]+(?:-[a-z0-9]+)*)\}$`)
	v2ExecutionHeading      = regexp.MustCompile(`(?i)^(?:phase\s+[1-9][0-9]*(?:[A-Z][0-9]*)*|task\s+[1-9][0-9]*(?:[A-Z][0-9]*)*\.[1-9][0-9]*)(?:\s+.*|[-:–—.(].*|$)`)
)

type V2DetailSection struct {
	Ref     string `json:"ref"`
	Heading string `json:"heading"`
	Content string `json:"content"`
}

type v2DetailHeading struct {
	ref   string
	title string
	level int
	start int
	line  int
}

func ParseV2MarkdownDetails(tree PlanTree, markdown string) ([]V2DetailSection, error) {
	if len(markdown) > MaxPlanContentBytes {
		return nil, validationError(ErrorTooLarge, "details", 0, "Markdown details exceed size limit")
	}
	if !utf8.ValidString(markdown) {
		return nil, validationError(ErrorInvalidUTF8, "details", 0, "Markdown details must be UTF-8")
	}
	if strings.TrimSpace(markdown) == "" {
		return nil, validationError(ErrorInvalidFormat, "details", 0, "Markdown details must describe domain requirements")
	}

	source := []byte(markdown)
	root := v2DetailsMarkdownParser.Parser().Parse(text.NewReader(source))
	headings := make([]v2DetailHeading, 0, 16)
	anchors := make(map[string]int)
	var violation error
	err := ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		if _, quoted := node.(*ast.Blockquote); quoted {
			return ast.WalkSkipChildren, nil
		}
		switch current := node.(type) {
		case *extensionast.TaskCheckBox:
			violation = validationError(ErrorInvalidChecklist, "details", 0, "Markdown task checkboxes cannot store V2 execution progress")
			return ast.WalkStop, nil
		case *ast.Heading:
			if current.Parent() != root {
				return ast.WalkContinue, nil
			}
			if len(headings) >= MaxV2DetailHeadings {
				violation = validationError(ErrorTooLarge, "details", 0, "too many Markdown detail headings")
				return ast.WalkStop, nil
			}
			start, line := v2HeadingStart(current, source)
			rawTitle := strings.TrimSpace(v2UnescapeHeading(html.UnescapeString(v2MarkdownInlineText(current, source))))
			title := rawTitle
			ref := ""
			if explicit := v2HeadingReference.FindStringSubmatchIndex(rawTitle); explicit != nil {
				ref = rawTitle[explicit[2]:explicit[3]]
				title = strings.TrimSpace(rawTitle[:explicit[0]])
			}
			if title == "" {
				violation = validationError(ErrorInvalidHeading, "details", line, "detail headings must have a semantic title")
				return ast.WalkStop, nil
			}
			if v2ReservedHeading(title) || v2ExecutionHeading.MatchString(title) {
				violation = validationError(ErrorInvalidHeading, "details", line, "execution order and progress headings are forbidden in V2 Markdown")
				return ast.WalkStop, nil
			}
			if ref == "" {
				ref = v2HeadingSlug(title)
			}
			if ref != "" {
				anchors[ref]++
			}
			headings = append(headings, v2DetailHeading{
				ref: ref, title: title, level: current.Level, start: start, line: line,
			})
		case *ast.ListItem:
			if listParagraph := current.FirstChild(); listParagraph != nil {
				if listParagraph.Kind() == ast.KindParagraph || listParagraph.Kind() == ast.KindTextBlock {
					line := strings.TrimSpace(html.UnescapeString(v2MarkdownInlineText(listParagraph, source)))
					if v2ExecutionHeading.MatchString(line) {
						violation = validationError(ErrorInvalidChecklist, "details", 0, "ordered phase/task items belong in YAML, not Markdown")
						return ast.WalkStop, nil
					}
				}
			}
		}
		return ast.WalkContinue, nil
	})
	if err != nil {
		return nil, err
	}
	if violation != nil {
		return nil, violation
	}
	for index, phase := range tree.Phases {
		for taskIndex, task := range phase.Tasks {
			if task.DetailsRef == "" {
				continue
			}
			field := "phases[" + strconv.Itoa(index) + "].tasks[" + strconv.Itoa(taskIndex) + "].details_ref"
			switch anchors[task.DetailsRef] {
			case 0:
				return nil, validationError(ErrorInvalidFormat, field, 0, "semantic detail heading not found")
			case 1:
			default:
				return nil, validationError(ErrorInvalidFormat, field, 0, "semantic detail heading is ambiguous")
			}
		}
	}
	sections := make([]V2DetailSection, 0, len(headings))
	for index, heading := range headings {
		end := len(source)
		for next := index + 1; next < len(headings); next++ {
			if headings[next].level <= heading.level {
				end = headings[next].start
				break
			}
		}
		if heading.ref == "" {
			continue
		}
		if end < heading.start {
			return nil, validationError(ErrorInvalidFormat, "details", heading.line, "invalid Markdown section bounds")
		}
		sections = append(sections, V2DetailSection{
			Ref: heading.ref, Heading: heading.title,
			Content: strings.TrimSpace(string(source[heading.start:end])),
		})
	}
	return sections, nil
}

func v2UnescapeHeading(value string) string {
	var output strings.Builder
	for index := 0; index < len(value); index++ {
		if value[index] == '\\' && index+1 < len(value) && strings.ContainsRune("\\`*_{}[]()#+-.!<>|~", rune(value[index+1])) {
			index++
		}
		output.WriteByte(value[index])
	}
	return output.String()
}

func (data V2PlanData) DetailByRef(ref string) (string, bool) {
	if ref == "" {
		return "", false
	}
	var content string
	found := false
	for _, section := range data.DetailSections {
		if section.Ref != ref {
			continue
		}
		if found {
			return "", false
		}
		content, found = section.Content, true
	}
	return content, found
}

func hydrateV2ContentTree(tree *PlanTree, markdown string) error {
	sections, err := ParseV2MarkdownDetails(PlanTree{}, markdown)
	if err != nil {
		return err
	}
	byRef := make(map[string][]V2DetailSection, len(sections))
	claimed := make(map[string]string)
	for _, section := range sections {
		byRef[section.Ref] = append(byRef[section.Ref], section)
	}
	resolve := func(ref, field string) (V2DetailSection, error) {
		if ref == "" {
			return V2DetailSection{}, validationError(ErrorInvalidFormat, field, 0, "content_ref is required")
		}
		if err := validateTreeContentRef(ref, field); err != nil {
			return V2DetailSection{}, err
		}
		if len(byRef[ref]) != 1 {
			return V2DetailSection{}, validationError(ErrorInvalidFormat, field, 0, "content_ref must resolve to one unique Markdown heading")
		}
		if owner, found := claimed[ref]; found && owner != field {
			return V2DetailSection{}, validationError(ErrorInvalidFormat, field, 0, "content_ref must identify a distinct Markdown heading")
		}
		claimed[ref] = field
		return byRef[ref][0], nil
	}
	root, err := resolve(tree.ContentRef, "content_ref")
	if err != nil {
		return err
	}
	firstHeading := strings.Index(markdown, "\n## ")
	if firstHeading < 0 {
		firstHeading = len(markdown)
	}
	tree.Title = root.Heading
	if tree.Overview == "" {
		tree.Overview = v2SectionBody(markdown[:firstHeading])
	}
	if tree.Overview == "" {
		return validationError(ErrorInvalidFormat, "content_ref", 0, "root content requires an overview")
	}
	for phaseIndex := range tree.Phases {
		phase := &tree.Phases[phaseIndex]
		field := fmt.Sprintf("phases[%d].content_ref", phaseIndex)
		section, err := resolve(phase.ContentRef, field)
		if err != nil {
			return err
		}
		phase.Title = section.Heading
		for taskIndex := range phase.Tasks {
			task := &phase.Tasks[taskIndex]
			section, err := resolve(task.ContentRef, fmt.Sprintf("phases[%d].tasks[%d].content_ref", phaseIndex, taskIndex))
			if err != nil {
				return err
			}
			task.Title = section.Heading
		}
		for gateIndex := range phase.Acceptance {
			gate := &phase.Acceptance[gateIndex]
			section, err := resolve(gate.ContentRef, fmt.Sprintf("phases[%d].acceptance[%d].content_ref", phaseIndex, gateIndex))
			if err != nil {
				return err
			}
			gate.Title = section.Heading
		}
	}
	for index := range tree.Acceptance {
		gate := &tree.Acceptance[index]
		section, err := resolve(gate.ContentRef, fmt.Sprintf("acceptance[%d].content_ref", index))
		if err != nil {
			return err
		}
		gate.Title = section.Heading
	}
	return nil
}

func v2SectionBody(section string) string {
	lines := strings.SplitN(section, "\n", 2)
	if len(lines) < 2 {
		return ""
	}
	return strings.TrimSpace(lines[1])
}

func v2MarkdownInlineText(node ast.Node, source []byte) string {
	var output strings.Builder
	var visit func(ast.Node)
	visit = func(current ast.Node) {
		switch value := current.(type) {
		case *ast.Text:
			output.Write(value.Segment.Value(source))
			if value.SoftLineBreak() || value.HardLineBreak() {
				output.WriteByte(' ')
			}
			return
		case *ast.String:
			output.Write(value.Value)
			return
		case *ast.AutoLink:
			output.Write(value.Label(source))
			return
		case *ast.RawHTML:
			return
		}
		for child := current.FirstChild(); child != nil; child = child.NextSibling() {
			visit(child)
		}
	}
	visit(node)
	return output.String()
}

func v2ReservedHeading(title string) bool {
	switch strings.ToLower(strings.TrimSpace(title)) {
	case "implementation order", "ordered phases", "execution rules",
		"why this order", "terminal acceptance":
		return true
	default:
		return false
	}
}

func v2HeadingStart(heading *ast.Heading, source []byte) (int, int) {
	if heading.Lines().Len() == 0 {
		return 0, 1
	}
	at := heading.Lines().At(0).Start
	if at > len(source) {
		at = len(source)
	}
	start := bytes.LastIndexByte(source[:at], '\n') + 1
	return start, bytes.Count(source[:start], []byte{'\n'}) + 1
}

func v2HeadingSlug(value string) string {
	normalized := norm.NFD.String(strings.ToLower(value))
	var output strings.Builder
	pendingSeparator := false
	for _, r := range normalized {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if r == 'đ' {
			r = 'd'
		}
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			if pendingSeparator && output.Len() > 0 {
				output.WriteByte('-')
			}
			output.WriteRune(r)
			pendingSeparator = false
		} else {
			pendingSeparator = true
		}
	}
	result := output.String()
	if len(result) > MaxTreeDetailsRef {
		return ""
	}
	return result
}
