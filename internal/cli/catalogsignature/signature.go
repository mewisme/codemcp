// Package catalogsignature fingerprints static Cobra argument declarations
// for the CLI catalog generator. It is deliberately separate from the CLI
// runtime: generated descriptors must not depend on source files at runtime.
package catalogsignature

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Digest returns a deterministic fingerprint of Cobra Args expressions and
// static arity-constructor call sites. It does not evaluate Go expressions,
// invoke validation callbacks or read runtime configuration.
func Digest(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", fmt.Errorf("scan CLI source for Args contracts: %w", err)
	}
	var contracts []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), filepath.Join(dir, name), nil, 0)
		if err != nil {
			return "", fmt.Errorf("parse %s: %w", name, err)
		}
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.CompositeLit:
				if !isCobraCommand(n.Type) {
					return true
				}
				for _, element := range n.Elts {
					field, ok := element.(*ast.KeyValueExpr)
					if !ok {
						continue
					}
					id, ok := field.Key.(*ast.Ident)
					if !ok || id.Name != "Args" {
						continue
					}
					contracts = append(contracts, name+":args:"+formatExpr(field.Value))
				}
			case *ast.CallExpr:
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				pkg, ok := sel.X.(*ast.Ident)
				if !ok || pkg.Name != "cobra" {
					return true
				}
				switch sel.Sel.Name {
				case "ExactArgs", "MinimumNArgs", "MaximumNArgs", "RangeArgs", "MatchAll", "MatchAllArgs":
					contracts = append(contracts, name+":arity:"+formatExpr(n))
				}
			}
			return true
		})
	}
	if len(contracts) == 0 {
		return "", fmt.Errorf("no Cobra Args syntax contracts found under %s", dir)
	}
	slices.Sort(contracts)
	h := sha256.New()
	for _, contract := range contracts {
		_, _ = h.Write([]byte(contract))
		_, _ = h.Write([]byte{0})
	}
	return "sha256:" + hex.EncodeToString(h.Sum(nil)), nil
}

func isCobraCommand(expr ast.Expr) bool {
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Command" {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "cobra"
}

func formatExpr(expr ast.Expr) string {
	var buf strings.Builder
	if err := format.Node(&buf, token.NewFileSet(), expr); err != nil {
		return ""
	}
	return buf.String()
}
