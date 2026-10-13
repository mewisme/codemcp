package agent

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMarkdownToPlaintextGFM(t *testing.T) {
	tests := []struct {
		name, input, want string
	}{
		{"inline", "# Heading\n\n**bold** and *italic*, [link](https://example.com) &amp; `code`.", "Heading\n\nbold and italic, link & code."},
		{"tasks", "- [x] completed\n- [ ] next", "- [x] completed\n- [ ] next"},
		{"nested", "3. first\n   - nested\n   - next\n4. second", "3. first\n  - nested\n  - next\n4. second"},
		{"table", "| Name | Value |\n| --- | --- |\n| alpha | **42** |\n| beta | é |", "Name | Value\nalpha | 42\nbeta | é"},
		{"code", "Before\n\n```go\nfmt.Println(\"hi\")\n```\n\nAfter", "Before\n\nfmt.Println(\"hi\")\n\nAfter"},
		{"quote", "> quoted **message**\n> with continuation", "quoted message with continuation"},
		{"inline_html", "one <strong>two</strong> three", "one two three"},
		{"block_html", "<script>\nalert('not prose');\n</script>\n\nVisible", "Visible"},
		{"image_alt", "![illustration](https://example.com/img.png)", "illustration"},
		{"unicode", "Tiếng Việt, 日本語, 😊", "Tiếng Việt, 日本語, 😊"},
		{"malformed", "**unfinished [label](missing", "**unfinished [label](missing"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := MarkdownToPlaintext(tc.input)
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMarkdownToPlaintextBoundedUnicodeAndLegacyEmpty(t *testing.T) {
	if got := MarkdownToPlaintext(""); got != "" {
		t.Fatalf("empty Markdown became %q", got)
	}
	got := MarkdownToPlaintext(strings.Repeat("界", MaxResultBytes))
	if !utf8.ValidString(got) || len(got) > MaxResultBytes {
		t.Fatalf("conversion is not bounded UTF-8: %d bytes", len(got))
	}
}
