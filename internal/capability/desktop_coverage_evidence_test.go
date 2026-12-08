package capability

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDesktopRustCaseDeclaredRequiresRealRunnableTest(t *testing.T) {
	source := []byte(`
// #[test]
// fn commented_out() {}
const TEXT: &str = "#[test] fn in_string() {}";

#[test]
fn real_case() {}

#[tokio::test]
async fn async_case() {}

#[test]
#[ignore]
fn ignored_case() {}

fn plain_helper() {}

#[test]
fn real_case_extended() {}
`)
	for name, want := range map[string]bool{
		"real_case":     true,
		"async_case":    true,
		"commented_out": false,
		"in_string":     false,
		"ignored_case":  false,
		"plain_helper":  false,
		"real":          false,
		"missing":       false,
	} {
		if got := desktopRustCaseDeclared(name, source); got != want {
			t.Errorf("desktopRustCaseDeclared(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestDesktopEvidencePathsAreCanonicalRepositoryRelative(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "pkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pkg/owner.go", "pkg/owner_test.go"} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte("package pkg\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := checkDesktopProductionSources(root, "pkg/owner.go; pkg/owner.go"); err != nil {
		t.Fatalf("valid forward-slash evidence rejected: %v", err)
	}
	for _, evidence := range []string{
		"", "pkg", "pkg/missing.go", "pkg/owner_test.go", "pkg\\owner.go", "../pkg/owner.go",
		"./pkg/owner.go", "C:/pkg/owner.go", "//host/share/x.go", "pkg/owner.go;;pkg/owner.go",
	} {
		if err := checkDesktopProductionSources(root, evidence); err == nil {
			t.Errorf("evidence %q accepted", evidence)
		}
	}
}
