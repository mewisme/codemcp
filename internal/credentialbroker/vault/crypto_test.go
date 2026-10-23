package vault

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func testVault() *Vault {
	key := bytes.Repeat([]byte{0x42}, 32)
	return &Vault{
		encryptionKey: deriveKey(key, "cm/vault/encryption/v1"),
		indexKey:      deriveKey(key, "cm/vault/index/v1"),
		receiptKey:    deriveKey(key, "cm/vault/receipts/v1"),
		verifierKey:   deriveKey(key, "cm/vault/verifier/v1"),
	}
}

func TestCiphertextBindsAccountDomainNameAndRevision(t *testing.T) {
	v := testVault()
	scope := Scope{Domain: "oauth", Account: "account-A", Name: "refresh"}
	otherAccount := Scope{Domain: "oauth", Account: "account-B", Name: "refresh"}
	otherDomain := Scope{Domain: "tunnel", Account: "account-A", Name: "refresh"}
	otherName := Scope{Domain: "oauth", Account: "account-A", Name: "access"}
	original := []byte("secret-value-do-not-store-plaintext")
	nonce, encrypted, err := v.seal(scope, valuePurpose, 2, original)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encrypted, original) {
		t.Fatal("ciphertext contains unencrypted value")
	}
	recovered, err := v.open(scope, valuePurpose, 2, nonce, encrypted)
	if err != nil || !bytes.Equal(recovered, original) {
		t.Fatal("authenticated roundtrip failed")
	}
	for _, wrong := range []struct {
		scope    Scope
		purpose  byte
		revision int64
	}{
		{otherAccount, valuePurpose, 2},
		{otherDomain, valuePurpose, 2},
		{otherName, valuePurpose, 2},
		{scope, scopePurpose, 2},
		{scope, valuePurpose, 3},
	} {
		if _, err := v.open(wrong.scope, wrong.purpose, wrong.revision, nonce, encrypted); !errors.Is(err, ErrIntegrity) {
			t.Fatal("wrong authenticated scope unexpectedly decrypted")
		}
	}
	encrypted[0] ^= 1
	if _, err := v.open(scope, valuePurpose, 2, nonce, encrypted); !errors.Is(err, ErrIntegrity) {
		t.Fatal("tampered ciphertext unexpectedly decrypted")
	}
}

func TestKeyedIdentityAndReceiptDomainSeparation(t *testing.T) {
	v := testVault()
	scope := Scope{Domain: "auth", Account: "a", Name: "token"}
	other := Scope{Domain: "auth", Account: "b", Name: "token"}
	value := []byte("sensitive")
	if v.lookupTag(scope) == v.lookupTag(other) {
		t.Fatal("identity selectors collide")
	}
	if v.fingerprint(scope, value) == v.fingerprint(other, value) {
		t.Fatal("fingerprint not bound to identity")
	}
	if v.fingerprint(scope, value) == v.fingerprint(scope, []byte("different")) {
		t.Fatal("fingerprint not bound to value")
	}
	if v.receiptTag(scope, "00000000-0000-4000-8000-000000000001") ==
		v.receiptTag(other, "00000000-0000-4000-8000-000000000001") {
		t.Fatal("receipt identifiers cross credential scopes")
	}
	if v.requestDigest(scope, opSet, Expected{Generation: 1}, 0, v.fingerprint(scope, value)) ==
		v.requestDigest(scope, opSet, Expected{Generation: 2}, 0, v.fingerprint(scope, value)) {
		t.Fatal("CAS state not included in mutation digest")
	}
}

func TestSecretAndVaultAreRedactedByDefault(t *testing.T) {
	secret := NewSecret([]byte("top-secret"))
	vault := testVault()
	for _, text := range []string{
		fmt.Sprintf("%v", secret),
		fmt.Sprintf("%+v", secret),
		fmt.Sprintf("%#v", secret),
		fmt.Sprintf("%x", secret),
		fmt.Sprintf("%v", vault),
		fmt.Sprintf("%v", *vault),
		fmt.Sprintf("%+v", vault),
		fmt.Sprintf("%#v", vault),
		fmt.Sprintf("%+v", Scope{Domain: "oauth", Account: "private-account", Name: "token"}),
	} {
		if strings.Contains(text, "top-secret") || strings.Contains(text, "encryptionKey") ||
			strings.Contains(text, "indexKey") || strings.Contains(text, "private-account") {
			t.Fatal("default formatting reveals sensitive data")
		}
	}
	for _, value := range []any{secret, vault, Scope{Domain: "oauth", Account: "private-account", Name: "token"}} {
		encoded, err := json.Marshal(value)
		if err != nil || !bytes.Equal(encoded, []byte("null")) {
			t.Fatal("default JSON encoding must not disclose secrets")
		}
	}
	copyValue := secret.Bytes()
	copyValue[0] = 'X'
	if bytes.Equal(secret.Bytes(), copyValue) {
		t.Fatal("secret escaped through aliased byte slice")
	}
	secret.Erase()
	if len(secret.Bytes()) != 0 {
		t.Fatal("erased secret remains available")
	}
}

func TestExplicitProvisioningAndScopeValidation(t *testing.T) {
	if _, err := New(nil, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal("missing externally provisioned resources accepted")
	}
	if err := validateScope(Scope{Domain: "auth", Account: "", Name: "token"}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatal("missing credential identity accepted")
	}
	if err := validateRequestID("reused"); !errors.Is(err, ErrInvalidRequest) {
		t.Fatal("short mutation identifier accepted")
	}
	if err := validateExpected(Expected{Generation: 0}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatal("missing CAS generation accepted")
	}
	if _, err := New(&sql.DB{}, make([]byte, 32)); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal("all-zero provisioning key accepted")
	}
	if err := validateRequestID("valid-prefix-1234\nsecond-line"); !errors.Is(err, ErrInvalidRequest) {
		t.Fatal("control characters accepted in mutation identifier")
	}
	if err := validateScope(Scope{Domain: "oauth", Account: "account\nspoof", Name: "refresh"}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatal("control characters accepted in credential identity")
	}
}

func TestVaultRejectsImplicitBlankSetAndNilMutationReceiver(t *testing.T) {
	scope := Scope{Domain: "auth", Account: "account", Name: "token"}
	requestID := "native-vault-blank-set-01"
	if _, err := testVault().Set(context.Background(), scope, Expected{Generation: 1}, requestID, NewSecret(nil)); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("Set accepted an implicit blank credential: %v", err)
	}
	var absent *Vault
	if _, err := absent.Register(context.Background(), scope, requestID); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil vault registered an identity: %v", err)
	}
	if _, err := absent.Set(context.Background(), scope, Expected{Generation: 1}, requestID, NewSecret([]byte("secret"))); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil vault accepted a credential: %v", err)
	}
}
