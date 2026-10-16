package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBootstrapVerifierRejectsMissingInputs(t *testing.T) {
	for _, args := range [][]string{
		nil,
		{"--version", "v0.1.0"},
		{"--checksums", "a", "--bundle", "b"},
		{"--version", "v0.1.0", "--checksums", "a", "--bundle", "b", "extra"},
		{"--version", "v0.1.0", "--checksums", "a", "--bundle", "b", "--unknown"},
	} {
		if err := run(args); err == nil {
			t.Fatalf("accepted invalid bootstrap verifier args: %v", args)
		}
	}
}

func TestBootstrapVerifierRejectsForgedOrMissingSignature(t *testing.T) {
	dir := t.TempDir()
	checksum := filepath.Join(dir, "checksums.txt")
	bundle := filepath.Join(dir, "signature.sigstore.json")
	if err := os.WriteFile(checksum, []byte(strings.Repeat("a", 64)+"  codemcp_linux_amd64.tar.gz\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundle, []byte(`{"invalid":"sigstore"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"--version", "v0.1.0", "--checksums", checksum, "--bundle", bundle}); err == nil || !strings.Contains(err.Error(), "not trusted") {
		t.Fatalf("accepted forged signature: %v", err)
	}
	if err := run([]string{"--version", "v0.1.0", "--checksums", checksum, "--bundle", filepath.Join(dir, "missing")}); err == nil {
		t.Fatal("accepted missing signature bundle")
	}
}
