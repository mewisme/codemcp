package application

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

func TestStagedCredentialServiceRequiresAuthorizationAndRedactsValues(t *testing.T) {
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	account := secretstore.AccountName(secretstore.DomainOAuth, "provider", "hidden-account")
	const value = "private-credential-value-never-send-to-clients"
	if err := secretstore.New(root).Put(account, "released-file-authority"); err != nil {
		t.Fatal(err)
	}
	vault, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vault.PutCredential(t.Context(), secretstore.DomainOAuth, account, value, 0, "initial-stage-request-0001"); err != nil {
		t.Fatal(err)
	}
	if err := vault.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := NewStagedCredentialService(root, nil); !errors.Is(err, ErrStagedCredentialApproval) {
		t.Fatalf("credential service admitted a missing authorizer: %v", err)
	}
	denied, err := NewStagedCredentialService(root,
		func(context.Context, string, secretstore.Domain, string) error {
			return fmt.Errorf("denied: confidential=%s", value)
		})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := denied.List(t.Context(), ""); !errors.Is(err, ErrStagedCredentialApproval) ||
		strings.Contains(err.Error(), value) {
		t.Fatalf("unauthorized inventory revealed secret or was permitted: %v", err)
	}
	if _, err := denied.Rotate(t.Context(), secretstore.DomainOAuth, account, "unauthorized-change", 1, "denied-write-request-0001"); !errors.Is(err, ErrStagedCredentialApproval) {
		t.Fatalf("unauthorized rotate was allowed: %v", err)
	}
	allowedOperations := map[string]int{}
	authorized, err := NewStagedCredentialService(root,
		func(_ context.Context, operation string, scope secretstore.Domain, target string) error {
			allowedOperations[operation]++
			if operation == "list" && scope != secretstore.DomainOAuth {
				return errors.New("scope not permitted")
			}
			if operation != "list" && operation != "overview" && (scope != secretstore.DomainOAuth || target != account) {
				return errors.New("account scope not permitted")
			}
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	overview, err := authorized.Overview(t.Context())
	if err != nil || overview.SchemaVersion != 1 || overview.Accounts != 1 || overview.Revisions != 1 ||
		overview.Active {
		t.Fatalf("staged overview was incorrect: %+v, %v", overview, err)
	}
	items, err := authorized.List(t.Context(), secretstore.DomainOAuth)
	if err != nil || len(items) != 1 {
		t.Fatalf("scoped inventory: %v", err)
	}
	status, err := authorized.Status(t.Context(), secretstore.DomainOAuth, account)
	if err != nil || status.AccountHint != items[0].AccountHint || status.CurrentRevision != 1 {
		t.Fatalf("individual status not redacted or revision mismatched: %+v %v", status, err)
	}
	payload, err := json.Marshal(struct {
		Overview  StagedCredentialOverview
		Inventory []secretstore.CredentialInventoryItem
		Status    secretstore.CredentialInventoryItem
	}{overview, items, status})
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{value, account, "hidden-account", "released-file-authority"} {
		if strings.Contains(string(payload), forbidden) {
			t.Fatalf("staged registry API exposed protected account/secret: %s", payload)
		}
	}
	if _, err := authorized.List(t.Context(), secretstore.DomainTelegram); !errors.Is(err, ErrStagedCredentialApproval) {
		t.Fatalf("unauthorized domain inventory was returned: %v", err)
	}
	if _, err := authorized.Rotate(t.Context(), secretstore.DomainOAuth, account, "stale", 0, "stale-write-request-0001"); !errors.Is(err, secretstore.ErrRegistryRevisionConflict) {
		t.Fatalf("stale write was accepted: %v", err)
	}
	rotated, err := authorized.Rotate(t.Context(), secretstore.DomainOAuth, account, "new-private-value", 1, "approved-rotate-request-0001")
	if err != nil || rotated.Revision != 2 {
		t.Fatalf("approved CAS rotation failed: %+v %v", rotated, err)
	}
	pinned, err := authorized.Pin(t.Context(), secretstore.DomainOAuth, account, 1, 2, "approved-pin-request-0001")
	if err != nil || pinned.Revision != 3 {
		t.Fatalf("approved historical pin failed: %+v %v", pinned, err)
	}
	status, err = authorized.Status(t.Context(), secretstore.DomainOAuth, account)
	if err != nil || status.CurrentRevision != 3 || status.SelectedRevision != 1 {
		t.Fatalf("selected revision or CAS generation incorrect: %+v %v", status, err)
	}
	if err := authorized.Revoke(t.Context(), secretstore.DomainOAuth, account, 3, "revoke-without-remote-verification"); err == nil {
		t.Fatal("remote credential was cleared without verified revocation")
	}
	cleared, err := authorized.Clear(t.Context(), secretstore.DomainOAuth, account, 3, "approved-clear-request-0001")
	if err != nil || cleared.Revision != 4 {
		t.Fatalf("approved explicit Clear failed: %+v %v", cleared, err)
	}
	status, err = authorized.Status(t.Context(), secretstore.DomainOAuth, account)
	if err != nil || !status.Cleared || !status.Disabled || status.CurrentRevision != 4 {
		t.Fatalf("cleared status was not visible as redacted metadata: %+v %v", status, err)
	}
	if got, err := secretstore.New(root).Get(account); err != nil || got != "released-file-authority" {
		t.Fatalf("staged API mutated active production SecretStore: %v", err)
	}
	for _, operation := range []string{"overview", "list", "status", "rotate", "pin", "revoke", "clear"} {
		if allowedOperations[operation] < 1 {
			t.Fatalf("credential API operation %s bypassed the authorizer", operation)
		}
	}
}

func TestStagedCredentialServiceDoesNotAutoInitializeMissingVault(t *testing.T) {
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	service, err := NewStagedCredentialService(root,
		func(context.Context, string, secretstore.Domain, string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Overview(t.Context()); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("status call silently created a missing initialized SQLite store: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unauthorized registry creation touched config root: %v", err)
	}
}

func TestStagedCredentialServiceRefusesInterruptedBackendActivation(t *testing.T) {
	root := newStagedDiagnosticRoot(t)
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	service, err := NewStagedCredentialService(root,
		func(context.Context, string, secretstore.Domain, string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	for _, check := range []func() error{
		func() error { _, err := service.Overview(t.Context()); return err },
		func() error { _, err := service.List(t.Context(), ""); return err },
		func() error {
			_, err := service.Rotate(t.Context(), secretstore.DomainOAuth,
				secretstore.AccountName(secretstore.DomainOAuth, "sensitive"), "denied", 0, "denied-activation-0001")
			return err
		},
	} {
		if err := check(); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
			t.Fatalf("staged service operated with incomplete backend activation: %v", err)
		}
	}
}

func TestStagedCredentialServiceRejectsUntrustedApprovalContext(t *testing.T) {
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	denied, err := NewStagedCredentialService(root,
		func(context.Context, string, secretstore.Domain, string) error {
			return errors.New("operator did not authorize credential rotation")
		})
	if err != nil {
		t.Fatal(err)
	}
	// An approval-looking context field is not a substitute for the
	// independently enforced credential account authorization callback.
	ctx := controlguard.WithApproval(t.Context(), controlguard.Approval{
		Capability: "credential.staged.rotate",
	})
	if _, err := denied.Rotate(ctx, secretstore.DomainOAuth, "forged-account",
		"must-not-persist", 0, "forged-context-request-0001"); !errors.Is(err, ErrStagedCredentialApproval) {
		t.Fatalf("untrusted approval context bypassed credential authorizer: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unauthorized request initialized a credential store: %v", err)
	}
}

func TestStagedCredentialAuditRedactsApprovalAndMutationPayloads(t *testing.T) {
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	const value = "private-value-never-in-trace-events"
	const requestID = "private-request-id-never-in-trace-events"
	account := secretstore.AccountName(secretstore.DomainOAuth, "private-account-never-in-trace-events")
	events := []tracepkg.Event{}
	ctx := tracepkg.WithObserver(t.Context(), func(event tracepkg.Event) { events = append(events, event) })
	service, err := NewStagedCredentialService(root,
		func(_ context.Context, operation string, _ secretstore.Domain, _ string) error {
			if operation == "clear" {
				return errors.New("secret-denial-payload-never-in-trace-events")
			}
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := service.Rotate(ctx, secretstore.DomainOAuth, account, value, 0, requestID)
	if err != nil || receipt.Revision != 1 {
		t.Fatalf("approved staged rotate failed: receipt=%+v err=%v", receipt, err)
	}
	if _, err := service.Clear(ctx, secretstore.DomainOAuth, account, 1, "private-clear-request-0001"); !errors.Is(err, ErrStagedCredentialApproval) {
		t.Fatalf("denied staged clear was accepted: %v", err)
	}
	statuses := map[string]bool{}
	for _, event := range events {
		if event.Name != "credential.staged.audit" {
			t.Fatalf("unexpected staged audit event %q", event.Name)
		}
		for _, field := range event.Fields {
			if field.Key == "outcome" {
				statuses[fmt.Sprint(field.Value)] = true
			}
		}
		encoded, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{
			value, requestID, account, "private-account", "private-clear-request", "secret-denial-payload",
		} {
			if strings.Contains(string(encoded), secret) {
				t.Fatal("redacted credential trace included protected request material")
			}
		}
	}
	if !statuses["authorized"] || !statuses["committed"] || !statuses["denied"] {
		t.Fatalf("missing denied/approved/committed staged audit trace outcomes: %v", statuses)
	}
}
