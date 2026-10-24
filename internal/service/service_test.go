package service

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

func TestServiceIdentityIsStablePerRootAndScope(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	userID := ID(root, ScopeUser)
	if userID != ID(root, ScopeUser) {
		t.Fatal("service id is not stable")
	}
	if userID == ID(root, ScopeSystem) {
		t.Fatal("service scope did not affect identity")
	}
	if userID == ID(filepath.Join(root, "other"), ScopeUser) {
		t.Fatal("config root did not affect identity")
	}
}

func TestServiceArgsAlwaysPersistExplicitConfigRoot(t *testing.T) {
	spec := Spec{ID: "cm-user-test", Scope: ScopeUser, ConfigRoot: filepath.Join(t.TempDir(), "config"), EnvironmentHash: "env-hash"}
	args := Args(spec)
	if len(args) != 10 || args[0] != "--config-dir" || args[1] != spec.ConfigRoot || args[2] != "_service" || args[3] != "run" || args[8] != "--service-environment-hash" || args[9] != "env-hash" {
		t.Fatalf("args = %#v", args)
	}
}

func TestPhysicalConfigAliasRetainsExistingServiceIdentityAndRejectsForeignRuntime(t *testing.T) {
	parent := t.TempDir()
	canonical := filepath.Join(parent, "config")
	if err := os.Mkdir(canonical, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(parent, "alias")
	if err := os.Symlink(canonical, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			original, err := NewSpec(alias, binary, scope, Account{})
			if err != nil {
				t.Fatal(err)
			}
			canonicalSpec, err := NewSpec(canonical, binary, scope, Account{})
			if err != nil {
				t.Fatal(err)
			}
			if original.ID == canonicalSpec.ID {
				t.Fatalf("physical alias silently rekeyed historical managed identity: %q", original.ID)
			}
			if args := Args(original); args[1] != alias {
				t.Fatalf("managed launch no longer pins original alias: %v", args)
			}
			status := runtimecontrol.RuntimeStatus{Managed: true, ServiceID: original.ID, ServiceScope: string(scope)}
			if err := ValidateRuntimeOwner(status, true, original, "restart"); err != nil {
				t.Fatalf("original alias was rejected during owned restart: %v", err)
			}
			for _, action := range []string{"up", "restart", "down"} {
				var conflict *RuntimeOwnerConflictError
				if err := ValidateRuntimeOwner(status, true, canonicalSpec, action); !errors.As(err, &conflict) || conflict.Kind != RuntimeOwnerOther {
					t.Fatalf("%s through physical alias silently adopted existing service: %v", action, err)
				}
			}
		})
	}
}
