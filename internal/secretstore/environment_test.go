package secretstore

import (
	"errors"
	"strings"
	"testing"
)

func TestGetOrImportEnvironment(t *testing.T) {
	restore := UseMemoryForTesting()
	t.Cleanup(restore)
	store := New(t.TempDir())
	const account = "import-once"
	t.Setenv("CM_SECRET_TEST_TOKEN", "initial-value")
	if got, err := store.GetOrImportEnvironment(account, "CM_SECRET_TEST_TOKEN", nil); err != nil || got != "initial-value" {
		t.Fatalf("import value mismatch: got=%q err=%v", got, err)
	}
	t.Setenv("CM_SECRET_TEST_TOKEN", "changed-value")
	if got, err := store.GetOrImportEnvironment(account, "CM_SECRET_TEST_TOKEN", nil); err != nil || got != "initial-value" {
		t.Fatalf("stored value changed: got=%q err=%v", got, err)
	}
	if err := store.Clear(account); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CM_SECRET_TEST_TOKEN", "invalid")
	if _, err := store.GetOrImportEnvironment(account, "CM_SECRET_TEST_TOKEN", func(string) error { return errors.New("internal validation detail") }); err == nil || strings.Contains(err.Error(), "internal validation detail") {
		t.Fatalf("validation error was exposed: %v", err)
	}
	if _, err := store.Get(account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("invalid value persisted: %v", err)
	}
	for _, name := range []string{"TOKEN", "CM_SECRET_", "CM_SECRET_BAD=VALUE"} {
		if _, err := store.GetOrImportEnvironment(account, name, nil); err == nil {
			t.Fatalf("accepted invalid env name %q", name)
		}
	}
}
