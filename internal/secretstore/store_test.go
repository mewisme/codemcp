package secretstore

import (
	"errors"
	"strings"
	"testing"
)

func TestStoreMemoryRoundTrip(t *testing.T) {
	cleanup := UseMemoryForTesting()
	defer cleanup()
	store := New(t.TempDir())
	name := Name("tunnel", "runtime")
	if err := store.Set(name, "secret"); err != nil {
		t.Fatal(err)
	}
	if value, err := store.Get(name); err != nil || value != "secret" {
		t.Fatalf("value=%q err=%v", value, err)
	}
	if err := store.Set(name, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Get(name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err=%v", err)
	}
}

func TestTypedCredentialMutationsRequireExplicitIntent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	store := New(t.TempDir())
	first := AccountName(DomainTunnel, "runtime-key")
	second := AccountName(DomainTunnel, "admin-key")
	if err := store.Put(first, "original"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		mutation Mutation
	}{
		{"empty-set", Mutation{Name: first, Operation: MutationSet}},
		{"blank-set", Mutation{Name: first, Operation: MutationSet, Value: " "}},
		{"marker-set", Mutation{Name: first, Operation: MutationSet, Value: Marker}},
		{"nul-set", Mutation{Name: first, Operation: MutationSet, Value: "x\x00y"}},
		{"keep-with-value", Mutation{Name: first, Operation: MutationKeep, Value: "unexpected"}},
		{"clear-with-value", Mutation{Name: first, Operation: MutationClear, Value: "unexpected"}},
		{"unverified-revoke", Mutation{Name: first, Operation: MutationRevoke}},
		{"unknown", Mutation{Name: first, Operation: "change", Value: "unexpected"}},
		{"empty-account", Mutation{Name: "", Operation: MutationClear}},
		{"trimmed-account", Mutation{Name: first + " ", Operation: MutationClear}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := store.ApplyMutations([]Mutation{{Name: second, Operation: MutationSet, Value: "new"}, tc.mutation}); err == nil {
				t.Fatal("accepted an invalid credential mutation")
			}
			if value, err := store.Get(first); err != nil || value != "original" {
				t.Fatalf("original credential changed: %q, %v", value, err)
			}
			if _, err := store.Get(second); !errors.Is(err, ErrNotFound) {
				t.Fatalf("invalid mutation partially wrote a credential: %v", err)
			}
		})
	}
	if err := store.ApplyMutations([]Mutation{{Name: first, Operation: MutationKeep}, {Name: first, Operation: MutationClear}}); err == nil {
		t.Fatal("accepted duplicate mutation for the same account")
	}
	if err := store.Put(first, ""); err == nil {
		t.Fatal("blank typed set was treated as deletion")
	}
	if value, err := store.Get(first); err != nil || value != "original" {
		t.Fatalf("credential changed after blank typed set: %q, %v", value, err)
	}
	if err := store.ApplyMutations([]Mutation{{Name: first, Operation: MutationKeep}, {Name: second, Operation: MutationSet, Value: "another"}}); err != nil {
		t.Fatal(err)
	}
	if value, err := store.Get(first); err != nil || value != "original" {
		t.Fatalf("keep changed credential: %q, %v", value, err)
	}
	if value, err := store.Get(second); err != nil || value != "another" {
		t.Fatalf("typed set value=%q err=%v", value, err)
	}
	if err := store.Clear(first); err != nil {
		t.Fatal(err)
	}
	if err := store.Clear(first); err != nil {
		t.Fatalf("repeated typed clear: %v", err)
	}
	if _, err := store.Get(first); !errors.Is(err, ErrNotFound) {
		t.Fatalf("explicit clear did not delete credential: %v", err)
	}
}

func TestStoreCanBindPhysicalStateToFinalRootIdentity(t *testing.T) {
	cleanup := UseMemoryForTesting()
	defer cleanup()
	storageRoot := t.TempDir()
	stageIdentity := t.TempDir()
	finalIdentity := t.TempDir()
	name := AccountName(DomainTunnel, "runtime-key")
	stage := NewForIdentity(storageRoot, stageIdentity)
	final := NewForIdentity(storageRoot, finalIdentity)
	if err := stage.Set(name, "stage-secret"); err != nil {
		t.Fatal(err)
	}
	if _, err := final.Get(name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("final identity unexpectedly shared staged namespace: %v", err)
	}
	if err := final.Set(name, "final-secret"); err != nil {
		t.Fatal(err)
	}
	if got, err := NewForIdentity(storageRoot, stageIdentity).Get(name); err != nil || got != "stage-secret" {
		t.Fatalf("stage identity value=%q err=%v", got, err)
	}
	if got, err := NewForIdentity(storageRoot, finalIdentity).Get(name); err != nil || got != "final-secret" {
		t.Fatalf("final identity value=%q err=%v", got, err)
	}
}

func TestStoreApplyRollsBack(t *testing.T) {
	backend := &failingBackend{memoryBackend: newMemoryBackend(), failAccount: Name("second")}
	store := &Store{service: "test", backend: backend}
	if err := store.Set(Name("first"), "old"); err != nil {
		t.Fatal(err)
	}
	err := store.Apply([]Change{{Name: Name("first"), Value: "new"}, {Name: Name("second"), Value: "value"}})
	if err == nil {
		t.Fatal("expected failure")
	}
	if value, getErr := store.Get(Name("first")); getErr != nil || value != "old" {
		t.Fatalf("rollback value=%q err=%v", value, getErr)
	}
}

func TestCanonicalServiceNamespaceAndAccountNames(t *testing.T) {
	store := New(t.TempDir())
	if !strings.HasPrefix(store.service, "codemcp/") {
		t.Fatalf("service namespace=%q", store.service)
	}
	if strings.Contains(store.service, "chatgpt-mcp") {
		t.Fatalf("legacy service namespace leaked into %q", store.service)
	}

	tests := []struct {
		domain Domain
		parts  []string
	}{
		{DomainAuth, []string{"mcp-token"}},
		{DomainTunnel, []string{"runtime-key"}},
		{DomainOAuth, []string{"provider-id", "access-token"}},
		{DomainUpstream, []string{"server-id", "header", "Authorization"}},
		{DomainCluster, []string{"relay-token"}},
	}
	for _, test := range tests {
		got := AccountName(test.domain, test.parts...)
		wantParts := append([]string{string(test.domain)}, test.parts...)
		if want := Name(wantParts...); got != want {
			t.Fatalf("account name domain=%q got=%q want=%q", test.domain, got, want)
		}
		if strings.Contains(got, "raw-secret-value") {
			t.Fatalf("account name contains secret material: %q", got)
		}
	}
}

func TestStoreRejectsEmptyRootAsUnavailable(t *testing.T) {
	store := New("   ")
	_, err := store.Get(AccountName(DomainTunnel, "runtime-key"))
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("err=%v", err)
	}
	var storeErr *Error
	if !errors.As(err, &storeErr) || storeErr.Operation != "read" {
		t.Fatalf("typed error=%#v err=%v", storeErr, err)
	}
}

func TestStoreBackendFailureIsTypedAndDiagnosable(t *testing.T) {
	account := AccountName(DomainOAuth, "provider-id", "access-token")
	store := &Store{service: "codemcp/test", backend: readFailBackend{err: errors.New("backend offline")}}
	_, err := store.Get(account)
	var storeErr *Error
	if !errors.As(err, &storeErr) {
		t.Fatalf("error type=%T err=%v", err, err)
	}
	if storeErr.Operation != "read" || storeErr.Account != account {
		t.Fatalf("typed error=%#v", storeErr)
	}
	if !strings.Contains(storeErr.Error(), "backend offline") {
		t.Fatalf("diagnostic=%q", storeErr.Error())
	}
}

type failingBackend struct {
	*memoryBackend
	failAccount string
}

func (f *failingBackend) Set(service, account, value string) error {
	if account == f.failAccount {
		return errors.New("boom")
	}
	return f.memoryBackend.Set(service, account, value)
}

type readFailBackend struct{ err error }

func (b readFailBackend) Set(string, string, string) error { return b.err }
func (b readFailBackend) Get(string, string) (string, error) {
	return "", b.err
}
func (b readFailBackend) Delete(string, string) error { return b.err }
