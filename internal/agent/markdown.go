package agent

import (
	"fmt"
	"html"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	extensionast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

var agentMarkdownParser = goldmark.New(goldmark.WithExtensions(extension.GFM))

// MarkdownToPlaintext renders Markdown as readable text for consumers that
// cannot present Markdown. Canonical agent results are never rewritten. Keep
// all text, including unbounded canonical result_markdown from agent_complete.
// The Goldmark AST, not HTML or regex replacements, determines which parts
// are visible text; raw HTML blocks and tags are deliberately not executed.
func MarkdownToPlaintext(markdown string) string {
	if markdown == "" {
		return ""
	}
	source := []byte(markdown)
	doc := agentMarkdownParser.Parser().Parse(text.NewReader(source))
	blocks := make([]string, 0, 8)
	for child := doc.FirstChild(); child != nil; child = child.NextSibling() {
		if content := markdownBlockText(child, source, 0); content != "" {
			blocks = append(blocks, content)
		}
	}
	return strings.TrimSpace(strings.Join(blocks, "\n\n"))
}

func markdownBlockText(node ast.Node, source []byte, depth int) string {
	switch n := node.(type) {
	case *ast.FencedCodeBlock:
		return markdownCodeText(n.Lines(), source)
	case *ast.CodeBlock:
		return markdownCodeText(n.Lines(), source)
	case *ast.Paragraph, *ast.TextBlock, *ast.Heading:
		return strings.TrimSpace(markdownInlineText(node, source))
	case *ast.List:
		rows := []string{}
		number := n.Start
		for child := n.FirstChild(); child != nil; child = child.NextSibling() {
			if child.Kind() != ast.KindListItem {
				continue
			}
			prefix := "- "
			if n.IsOrdered() {
				prefix = fmt.Sprintf("%d. ", number)
				number++
			}
			parts := []string{}
			for itemChild := child.FirstChild(); itemChild != nil; itemChild = itemChild.NextSibling() {
				if _, nested := itemChild.(*ast.List); nested {
					if content := markdownBlockText(itemChild, source, depth+1); content != "" {
						parts = append(parts, content)
					}
					continue
				}
				if content := markdownBlockText(itemChild, source, depth+1); content != "" {
					parts = append(parts, content)
				}
			}
			if len(parts) == 0 {
				continue
			}
			rows = append(rows, strings.Repeat("  ", depth)+prefix+strings.Join(parts, "\n"))
		}
		return strings.Join(rows, "\n")
	case *extensionast.Table:
		rows := []string{}
		for row := n.FirstChild(); row != nil; row = row.NextSibling() {
			cells := []string{}
			for cell := row.FirstChild(); cell != nil; cell = cell.NextSibling() {
				cells = append(cells, strings.TrimSpace(markdownInlineText(cell, source)))
			}
			if len(cells) > 0 {
				rows = append(rows, strings.Join(cells, " | "))
			}
		}
		return strings.Join(rows, "\n")
	case *ast.HTMLBlock:
		// HTML blocks can contain scripts and markup that are not user-visible.
		return ""
	default:
		parts := []string{}
		for child := node.FirstChild(); child != nil; child = child.NextSibling() {
			if content := markdownBlockText(child, source, depth); content != "" {
				parts = append(parts, content)
			}
		}
		return strings.Join(parts, "\n\n")
	}
}

func markdownCodeText(lines *text.Segments, source []byte) string {
	var result strings.Builder
	for i := 0; i < lines.Len(); i++ {
		segment := lines.At(i)
		result.Write(segment.Value(source))
	}
	return strings.TrimSuffix(result.String(), "\n")
}

func markdownInlineText(node ast.Node, source []byte) string {
	var result strings.Builder
	var visit func(ast.Node)
	visit = func(current ast.Node) {
		switch n := current.(type) {
		case *ast.Text:
			result.WriteString(html.UnescapeString(string(util.UnescapePunctuations(n.Segment.Value(source)))))
			if n.HardLineBreak() {
				result.WriteByte('\n')
			} else if n.SoftLineBreak() {
				result.WriteByte(' ')
			}
			return
		case *ast.String:
			result.WriteString(html.UnescapeString(string(n.Value)))
			return
		case *extensionast.TaskCheckBox:
			if n.IsChecked {
				result.WriteString("[x] ")
			} else {
				result.WriteString("[ ] ")
			}
			return
		case *ast.AutoLink:
			result.Write(n.Label(source))
			return
		case *ast.RawHTML:
			return // Never echo raw tags, scripts or attributes as prose.
		}
		for child := current.FirstChild(); child != nil; child = child.NextSibling() {
			visit(child)
		}
	}
	for child := node.FirstChild(); child != nil; child = child.NextSibling() {
		visit(child)
	}
	return result.String()
}
