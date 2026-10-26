package testutil

import (
	"path/filepath"
	"testing"
)

func TestMkdirTempUsesProjectTmp(t *testing.T) {
	dir, err := MkdirTemp("project-temp-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = RemoveAll(dir) })
	want, err := filepath.Abs(filepath.Join("..", "..", projectTempRoot))
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(dir) != want {
		t.Fatalf("temp parent = %q, want %q", filepath.Dir(dir), want)
	}
}
