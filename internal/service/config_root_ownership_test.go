package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVerifyInstalledConfigRootOwnerRetainsLexicalServiceIdentity(t *testing.T) {
	base := t.TempDir()
	physical := filepath.Join(base, "physical")
	if err := os.Mkdir(physical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		original := Spec{ID: ID(physical, scope), Scope: scope, ConfigRoot: physical}
		owner := installedConfigRootOwner{id: original.ID, scope: scope, configRoot: physical}
		if err := verifyInstalledConfigRootOwner(original, owner); err != nil {
			t.Fatalf("original installed service unexpectedly rejected: %v", err)
		}
		aliased := Spec{ID: ID(alias, scope), Scope: scope, ConfigRoot: alias}
		if err := verifyInstalledConfigRootOwner(aliased, owner); err == nil || !strings.Contains(err.Error(), original.ID) {
			t.Fatalf("same physical root registered under a distinct service ID: %v", err)
		}
		if err := verifyInstalledConfigRootOwner(original, installedConfigRootOwner{id: original.ID, scope: scope, configRoot: alias}); err == nil {
			t.Fatal("existing ID silently accepted a different lexical config root")
		}
	}
}

func TestVerifyInstalledConfigRootOwnerFailsClosedOnMalformedIdentity(t *testing.T) {
	root := t.TempDir()
	spec := Spec{ID: ID(root, ScopeUser), Scope: ScopeUser, ConfigRoot: root}
	for _, owner := range []installedConfigRootOwner{
		{id: ID(root, ScopeSystem), scope: ScopeUser, configRoot: root},
		{id: spec.ID, scope: ScopeUser, configRoot: "relative/path"},
		{id: spec.ID, scope: "unknown", configRoot: root},
	} {
		if err := verifyInstalledConfigRootOwner(spec, owner); err == nil {
			t.Fatalf("malformed installed owner accepted: %#v", owner)
		}
	}
}
