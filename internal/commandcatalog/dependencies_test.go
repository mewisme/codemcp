package commandcatalog

import (
	"go/parser"
	"go/token"
	"os"
	"strconv"
	"strings"
	"testing"
)

// The catalog must remain safe to import from both Cobra and MCP tools.
// Importing runtime packages here would create a CLI -> app -> tools cycle.
func TestCatalogHasNoRuntimeOrCLIImports(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, declaration := range file.Imports {
			path, err := strconv.Unquote(declaration.Path.Value)
			if err != nil {
				t.Fatal(err)
			}
			if strings.HasPrefix(path, "go.mewis.me/codemcp/internal/") &&
				path != "go.mewis.me/codemcp/internal/capability" {
				t.Errorf("%s: importing %q violates the neutral CLI catalog dependency boundary", name, path)
			}
			if strings.HasPrefix(path, "github.com/spf13/cobra") || strings.HasPrefix(path, "github.com/spf13/pflag") {
				t.Errorf("%s: importing Cobra/pflag creates an execution-oriented dependency: %q", name, path)
			}
		}
	}
}
