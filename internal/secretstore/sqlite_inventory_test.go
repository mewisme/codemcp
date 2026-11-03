package secretstore

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestCredentialRegistryInventoryRedactsAccountsAndSecrets(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()

	account := AccountName(DomainOAuth, "sensitive-identity@example.invalid")
	secret := "sensitive-inventory-secret"
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, secret, 0, "inventory-redacted-request-0001"); err != nil {
		t.Fatal(err)
	}
	items, err := registry.Inventory(t.Context())
	if err != nil || len(items) != 1 {
		t.Fatalf("inventory: items=%d err=%v", len(items), err)
	}
	if items[0].Scope != DomainOAuth || items[0].CurrentRevision != 1 || items[0].SelectedRevision != 1 ||
		items[0].Disabled || items[0].Cleared || !strings.HasPrefix(items[0].AccountHint, "account-") {
		t.Fatalf("incorrect redacted inventory metadata: %+v", items[0])
	}
	encoded, err := json.Marshal(items)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, []byte(account)) || bytes.Contains(encoded, []byte(secret)) ||
		bytes.Contains(encoded, []byte("sensitive-identity")) {
		t.Fatal("inventory disclosed account identity or secret")
	}
	if _, err := registry.ClearCredential(t.Context(), DomainOAuth, account, 1, "inventory-clear-request-0001"); err != nil {
		t.Fatal(err)
	}
	items, err = registry.Inventory(t.Context())
	if err != nil || len(items) != 1 || !items[0].Cleared || !items[0].Disabled ||
		items[0].CurrentRevision != 2 {
		t.Fatalf("cleared credential inventory incorrect: items=%+v err=%v", items, err)
	}
}
