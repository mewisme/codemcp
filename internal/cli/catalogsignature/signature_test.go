package catalogsignature

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDigestDetectsChangedArityButIgnoresFormatting(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "cli.go")
	write := func(content string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("package cli\nfunc run() { _ = &cobra.Command{Use: \"add\", Args: cobra.ExactArgs(1)} }\n")
	one, err := Digest(dir)
	if err != nil {
		t.Fatal(err)
	}
	write("package cli\n// comment\nfunc run() { _ = &cobra.Command{Args: cobra.ExactArgs(1), Use: \"add\"} }\n")
	equal, err := Digest(dir)
	if err != nil {
		t.Fatal(err)
	}
	if one != equal {
		t.Fatalf("format/comment/order-only edits changed Args fingerprint: %s != %s", one, equal)
	}
	write("package cli\nfunc run() { _ = &cobra.Command{Use: \"add\", Args: cobra.ExactArgs(2)} }\n")
	two, err := Digest(dir)
	if err != nil {
		t.Fatal(err)
	}
	if one == two {
		t.Fatalf("changing ExactArgs(1) to ExactArgs(2) was not detected: %s", one)
	}
	write("package cli\nfunc run() { n := cobra.RangeArgs(1, 2); _ = &cobra.Command{Args: n} }\n")
	rangeA, err := Digest(dir)
	if err != nil {
		t.Fatal(err)
	}
	write("package cli\nfunc run() { n := cobra.RangeArgs(1, 3); _ = &cobra.Command{Args: n} }\n")
	rangeB, err := Digest(dir)
	if err != nil {
		t.Fatal(err)
	}
	if rangeA == rangeB {
		t.Fatal("changing indirectly bound RangeArgs was not detected")
	}
}

func TestDigestRequiresCLIContracts(t *testing.T) {
	if _, err := Digest(t.TempDir()); err == nil {
		t.Fatal("empty directory unexpectedly generated a CLI source fingerprint")
	}
}
