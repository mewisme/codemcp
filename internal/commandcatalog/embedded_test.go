package commandcatalog

import (
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

func TestEmbeddedManifestIsVerifiableAndComplete(t *testing.T) {
	manifest, err := Embedded()
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Version != SchemaVersion || len(manifest.Commands) != 429 {
		t.Fatalf("unexpected CLI manifest version/count: %d / %d", manifest.Version, len(manifest.Commands))
	}
	index, err := Open(manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"<root>", "agent spawn", "agent reasoning", "find", "transport http status", "workspace show", "upstream server add", "llm provider add", "config set"} {
		command, ok := index.Lookup(path)
		if !ok || command.Visibility != Public {
			t.Fatalf("expected visible command %q", path)
		}
	}
	if command, ok := index.Lookup("find"); !ok || command.Classification != Presentation || command.Operation != nil || command.PresentationRole != "command-search" {
		t.Fatal("find must remain presentation-only, without application capability")
	}
	if _, ok := index.Lookup("_desktop"); ok {
		t.Fatal("hidden Desktop bootstrap path is exposed in embedded catalog")
	}
	if _, ok := index.Lookup("_service"); ok {
		t.Fatal("hidden service bootstrap path is exposed in embedded catalog")
	}
}

func TestEmbeddedManifestRejectsOversizedOrMalformedPayload(t *testing.T) {
	if _, err := decodeEmbedded([]byte("not gzip")); err == nil {
		t.Fatal("invalid gzip CLI manifest was accepted")
	}
	if _, err := decodeEmbedded(make([]byte, maxEmbeddedCatalogCompressedBytes+1)); err == nil ||
		!strings.Contains(err.Error(), "compressed") {
		t.Fatalf("oversized compressed manifest accepted: %v", err)
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(bytes.Repeat([]byte("a"), maxEmbeddedCatalogJSONBytes+1)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := decodeEmbedded(buffer.Bytes()); err == nil || !strings.Contains(err.Error(), "decoded") {
		t.Fatalf("oversized decompressed CLI manifest accepted: %v", err)
	}
}
