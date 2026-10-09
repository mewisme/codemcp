package commandcatalog

import "testing"

func TestEmbeddedManifestIsVerifiableAndComplete(t *testing.T) {
	manifest, err := Embedded()
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Version != SchemaVersion || len(manifest.Commands) != 331 {
		t.Fatalf("unexpected CLI manifest version/count: %d / %d", manifest.Version, len(manifest.Commands))
	}
	index, err := Open(manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"<root>", "agent spawn", "workspace show", "upstream server add", "llm provider add", "config set"} {
		command, ok := index.Lookup(path)
		if !ok || command.Visibility != Public {
			t.Fatalf("expected visible command %q", path)
		}
	}
	if _, ok := index.Lookup("_desktop"); ok {
		t.Fatal("hidden Desktop bootstrap path is exposed in embedded catalog")
	}
	if _, ok := index.Lookup("_service"); ok {
		t.Fatal("hidden service bootstrap path is exposed in embedded catalog")
	}
}
