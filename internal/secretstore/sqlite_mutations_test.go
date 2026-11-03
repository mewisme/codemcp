package secretstore

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRegistryTypedMutationsPinClearAndRevisions(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := AccountName(DomainOAuth, "account")
	receipt, err := registry.ApplyRegistryMutation(t.Context(), RegistryMutation{
		Scope: DomainOAuth, Account: account, Operation: MutationSet,
		Value: "first-credential", ExpectedRevision: 0, RequestID: "credential-set-request-0001",
	})
	if err != nil || receipt.Revision != 1 {
		t.Fatalf("initial Set: receipt=%+v err=%v", receipt, err)
	}
	if _, err := registry.ApplyRegistryMutation(t.Context(), RegistryMutation{
		Scope: DomainOAuth, Account: account, Operation: MutationKeep, ExpectedRevision: 1,
	}); err != nil {
		t.Fatalf("Keep mutated or rejected valid revision: %v", err)
	}
	if _, err := registry.ApplyRegistryMutation(t.Context(), RegistryMutation{
		Scope: DomainOAuth, Account: account, Operation: MutationKeep, ExpectedRevision: 0,
	}); !errors.Is(err, ErrRegistryRevisionConflict) {
		t.Fatalf("Keep accepted stale revision: %v", err)
	}
	receipt, err = registry.PutCredential(t.Context(), DomainOAuth, account, "second-credential", 1, "credential-set-request-0002")
	if err != nil || receipt.Revision != 2 {
		t.Fatalf("rotate credential: receipt=%+v err=%v", receipt, err)
	}
	receipt, err = registry.PinCredentialRevision(t.Context(), DomainOAuth, account, 1, 2, "pin-credential-request-0001")
	if err != nil || receipt.Revision != 3 {
		t.Fatalf("pin old credential: %+v err=%v", receipt, err)
	}
	if got, selected, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || got != "first-credential" || selected != 1 {
		t.Fatalf("pin selected wrong value: rev=%d got=%s err=%v", selected, got, err)
	}
	// A new rotation does not override an operator-selected historical value.
	receipt, err = registry.PutCredential(t.Context(), DomainOAuth, account, "third-credential", 3, "credential-set-request-0003")
	if err != nil || receipt.Revision != 4 {
		t.Fatalf("rotate pinned credential: %+v err=%v", receipt, err)
	}
	if got, _, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || got != "first-credential" {
		t.Fatalf("rotation silently removed manual pin: %v", err)
	}
	receipt, err = registry.PinCredentialRevision(t.Context(), DomainOAuth, account, 0, 4, "unpin-credential-request-0001")
	if err != nil || receipt.Revision != 5 {
		t.Fatalf("unpin credential: %+v err=%v", receipt, err)
	}
	if got, selected, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || got != "third-credential" || selected != 4 {
		t.Fatalf("unpin did not select latest value: rev=%d err=%v", selected, err)
	}
	if _, err := registry.PinCredentialRevision(t.Context(), DomainOAuth, account, 99, 5, "pin-credential-request-0002"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown pin revision was accepted: %v", err)
	}
	if _, err := registry.ApplyRegistryMutation(t.Context(), RegistryMutation{
		Scope: DomainOAuth, Account: account, Operation: MutationRevoke, ExpectedRevision: 5,
	}); err == nil {
		t.Fatal("remote revoke was silently treated as local Clear")
	}
	receipt, err = registry.ApplyRegistryMutation(t.Context(), RegistryMutation{
		Scope: DomainOAuth, Account: account, Operation: MutationClear, ExpectedRevision: 5, RequestID: "clear-credential-request-0001",
	})
	if err != nil || receipt.Revision != 6 {
		t.Fatalf("explicit Clear failed: %+v err=%v", receipt, err)
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainOAuth, account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cleared account remained readable: %v", err)
	}
	if _, err := registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{}, 6, "policy-revive-cleared-request-0001"); err == nil {
		t.Fatal("policy re-enabled a cleared credential without an explicit new Set")
	}
	if revision, err := registry.CredentialRevision(t.Context(), DomainOAuth, account); err != nil || revision != 6 {
		t.Fatalf("rejected resurrection changed revision: %d, %v", revision, err)
	}
	repeated, err := registry.ClearCredential(t.Context(), DomainOAuth, account, 5, "clear-credential-request-0001")
	if err != nil || repeated.Revision != 6 {
		t.Fatalf("repeated Clear was not idempotent: %+v err=%v", repeated, err)
	}
	receipt, err = registry.PutCredential(t.Context(), DomainOAuth, account, "recovered-credential", 6, "credential-set-request-0004")
	if err != nil || receipt.Revision != 7 {
		t.Fatalf("credential Set after Clear failed: %+v err=%v", receipt, err)
	}
	if got, selected, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || got != "recovered-credential" || selected != 7 {
		t.Fatalf("reinstated credential not available: rev=%d err=%v", selected, err)
	}
	var revisions int
	if err := registry.db.QueryRow("SELECT COUNT(*) FROM credential_revisions").Scan(&revisions); err != nil || revisions != 4 {
		t.Fatalf("immutable credential revisions lost: count=%d err=%v", revisions, err)
	}
}

func TestRegistryConcurrentCrossConnectionCAS(t *testing.T) {
	root := newManagedRegistryRoot(t)
	first, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	account := AccountName(DomainTunnel, "admin")
	results := make(chan error, 2)
	begin := make(chan struct{})
	var group sync.WaitGroup
	for i, registry := range []*CredentialRegistry{first, second} {
		group.Add(1)
		go func(i int, registry *CredentialRegistry) {
			defer group.Done()
			<-begin
			_, err := registry.PutCredential(t.Context(), DomainTunnel, account,
				"secret-value", 0, "cross-connection-request-000"+string(rune('1'+i)))
			results <- err
		}(i, registry)
	}
	close(begin)
	group.Wait()
	close(results)
	success, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			success++
		case errors.Is(err, ErrRegistryRevisionConflict):
			stale++
		default:
			t.Fatalf("concurrent SQLite writer returned non-CAS error: %v", err)
		}
	}
	if success != 1 || stale != 1 {
		t.Fatalf("concurrent registry Set: success=%d conflict=%d", success, stale)
	}
	if revision, err := first.CredentialRevision(t.Context(), DomainTunnel, account); err != nil || revision != 1 {
		t.Fatalf("registry revision after concurrent writer=%d err=%v", revision, err)
	}
}

func TestRegistryPolicyExpiryDisableAndIdempotency(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := Name("oauth", "deadline")
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, "still-encrypted", 0, "policy-set-request-0001"); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	receipt, err := registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{ExpiresAt: &past}, 1, "policy-expire-request-0001")
	if err != nil || receipt.Revision != 2 {
		t.Fatalf("expiry policy failed: %+v err=%v", receipt, err)
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainOAuth, account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired credential was still readable: %v", err)
	}
	repeated, err := registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{ExpiresAt: &past}, 1, "policy-expire-request-0001")
	if err != nil || repeated.Revision != receipt.Revision {
		t.Fatalf("policy receipt was not idempotent: %+v err=%v", repeated, err)
	}
	future := time.Now().Add(24 * time.Hour)
	if _, err := registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{ExpiresAt: &future}, 1, "policy-stale-request-0001"); !errors.Is(err, ErrRegistryRevisionConflict) {
		t.Fatalf("stale expiry policy accepted: %v", err)
	}
	receipt, err = registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{Disabled: true}, 2, "policy-disable-request-0001")
	if err != nil || receipt.Revision != 3 {
		t.Fatalf("disable policy failed: %+v err=%v", receipt, err)
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainOAuth, account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("disabled credential was readable: %v", err)
	}
	receipt, err = registry.SetCredentialPolicy(t.Context(), DomainOAuth, account,
		CredentialPolicy{}, 3, "policy-enable-request-0001")
	if err != nil || receipt.Revision != 4 {
		t.Fatalf("enable policy failed: %+v err=%v", receipt, err)
	}
	if got, selected, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || got != "still-encrypted" || selected != 1 {
		t.Fatalf("enabling credential lost the immutable encrypted value: selected=%d err=%v", selected, err)
	}
}

func TestRegistryCASChild(t *testing.T) {
	root := os.Getenv("CM_REGISTRY_CAS_CHILD_ROOT")
	if root == "" {
		return
	}
	registry, err := OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	_, err = registry.PutCredential(t.Context(), DomainTunnel, Name("runtime"),
		"child-process-secret", 0, os.Getenv("CM_REGISTRY_CAS_CHILD_REQUEST"))
	switch {
	case err == nil:
		t.Log("registry-cas-committed")
	case errors.Is(err, ErrRegistryRevisionConflict):
		t.Log("registry-cas-stale")
	default:
		t.Fatal(err)
	}
}

func TestRegistryCASAcrossProcesses(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	type childResult struct {
		output []byte
		err    error
	}
	results := make(chan childResult, 2)
	var group sync.WaitGroup
	for i := 0; i < 2; i++ {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			command := exec.Command(executable, "-test.run=^TestRegistryCASChild$", "-test.v")
			command.Env = append(os.Environ(),
				"CM_REGISTRY_CAS_CHILD_ROOT="+root,
				"CM_REGISTRY_CAS_CHILD_REQUEST=registry-child-request-000"+string(rune('1'+i)))
			out, err := command.CombinedOutput()
			results <- childResult{out, err}
		}(i)
	}
	group.Wait()
	close(results)
	committed, conflicts := 0, 0
	for result := range results {
		if result.err != nil {
			t.Fatalf("registry child failed: %v: %s", result.err, result.output)
		}
		switch {
		case strings.Contains(string(result.output), "registry-cas-committed"):
			committed++
		case strings.Contains(string(result.output), "registry-cas-stale"):
			conflicts++
		default:
			t.Fatalf("registry child produced no CAS result: %s", result.output)
		}
	}
	if committed != 1 || conflicts != 1 {
		t.Fatalf("cross-process registry CAS admitted %d writers and %d conflicts", committed, conflicts)
	}
	reopened, err := OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if revision, err := reopened.CredentialRevision(t.Context(), DomainTunnel, Name("runtime")); err != nil || revision != 1 {
		t.Fatalf("cross-process committed unexpected registry revision %d: %v", revision, err)
	}
}
