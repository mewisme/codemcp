package auth

import (
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/secretstore"
)

func TestMutateTokenTypedOperationsAndRevision(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	root := t.TempDir()

	apply := func(m TokenMutation) error { return MutateToken(root, "mcp", m) }
	if err := apply(TokenMutation{Operation: secretstore.MutationKeep}); err != nil {
		t.Fatal(err)
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationSet, Value: "  "}); err == nil {
		t.Fatal("blank Set accepted")
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationSet, Value: secretstore.Marker}); err == nil {
		t.Fatal("marker Set accepted")
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationSet, Value: "first"}); err != nil {
		t.Fatal(err)
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationKeep}); err != nil {
		t.Fatal(err)
	}
	for _, mutation := range []TokenMutation{
		{Operation: secretstore.MutationSet, Value: "unexpected"},
		{Operation: secretstore.MutationSet, Value: "unexpected", ExpectedHash: HashToken("stale")},
		{Operation: secretstore.MutationClear},
		{Operation: secretstore.MutationClear, ExpectedHash: HashToken("stale")},
		{Operation: secretstore.MutationRevoke, ExpectedHash: HashToken("first")},
	} {
		if err := apply(mutation); err == nil {
			t.Fatalf("unsafe mutation accepted: %#v", mutation)
		}
		got, err := LoadToken(root, "mcp")
		if err != nil || got != "first" {
			t.Fatalf("failed mutation changed original credential: %q, %v", got, err)
		}
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationSet, Value: "second", ExpectedHash: HashToken("first")}); err != nil {
		t.Fatal(err)
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationClear, ExpectedHash: HashToken("first")}); !errors.Is(err, ErrStaleTokenMutation) {
		t.Fatalf("stale clear err=%v", err)
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationClear, ExpectedHash: HashToken("second")}); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadToken(root, "mcp"); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("credential not cleared: %v", err)
	}
	if err := apply(TokenMutation{Operation: secretstore.MutationClear}); err != nil {
		t.Fatalf("idempotent absent clear: %v", err)
	}
}

func TestMutateTokenRejectsUnsupportedKind(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	if err := MutateToken(t.TempDir(), "admin", TokenMutation{Operation: secretstore.MutationSet, Value: "secret"}); err == nil {
		t.Fatal("unsupported credential kind accepted")
	}
}
