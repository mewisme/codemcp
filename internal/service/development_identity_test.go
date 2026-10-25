package service

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

func TestManagedGoRunRestartsPreserveIdentityAndCredentialSnapshots(t *testing.T) {
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			sourceRoot := writeDevelopmentSourceFixture(t)
			t.Chdir(sourceRoot)
			t.Setenv("PWD", sourceRoot)

			base := t.TempDir()
			configRoot := filepath.Join(base, "config")
			if err := os.Mkdir(configRoot, 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("CM_CONFIG_DIR", configRoot)
			protected := map[string][]byte{
				"config.json":                 []byte("{\"existing\":true}\n"),
				"credentials.sqlite":          {0x00, 0x63, 0x72, 0x65, 0x64, 0xff, 0x00},
				filepath.Join("vault", "key"): []byte("surrogate-vault-data\x00\xff"),
			}
			for name, content := range protected {
				path := filepath.Join(configRoot, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, content, 0600); err != nil {
					t.Fatal(err)
				}
			}
			snapshot := EnvironmentSnapshot{Version: environmentVersion, Values: map[string]string{
				"PATH": filepath.Join(base, "bin"), "CM_TEST_RUNTIME": "persistent-environment",
			}}
			environmentHash, err := SaveEnvironment(configRoot, snapshot)
			if err != nil {
				t.Fatal(err)
			}
			environmentBytes, err := os.ReadFile(EnvironmentPath(configRoot))
			if err != nil {
				t.Fatal(err)
			}
			protected[filepath.Join("runtime", "environment.json")] = environmentBytes
			assertProtected := func(restart int) {
				t.Helper()
				for name, want := range protected {
					got, err := os.ReadFile(filepath.Join(configRoot, name))
					if err != nil || !bytes.Equal(got, want) {
						t.Fatalf("restart %d modified protected %s: err=%v", restart, name, err)
					}
				}
			}

			transient := filepath.Join(t.TempDir(), "go-build-initial", "b001", "exe", "cm")
			if err := os.MkdirAll(filepath.Dir(transient), 0700); err != nil {
				t.Fatal(err)
			}
			previousData := []byte("initial-go-run-build")
			if err := os.WriteFile(transient, previousData, 0755); err != nil {
				t.Fatal(err)
			}
			previousBinary, err := PrepareManagedBinary(configRoot, transient)
			if err != nil {
				t.Fatal(err)
			}
			initial, err := NewSpec(configRoot, previousBinary, scope, Account{Username: "fixture-user"})
			if err != nil {
				t.Fatal(err)
			}
			initial.EnvironmentHash = environmentHash
			owner := installedConfigRootOwner{id: initial.ID, scope: scope, configRoot: configRoot}
			initialArgs := Args(initial)

			outside := t.TempDir()
			t.Chdir(outside)
			t.Setenv("PWD", outside)
			previousBuildCommand := ""
			previousPID := 0
			var running runtimecontrol.RuntimeStatus
			for restart := 1; restart <= 3; restart++ {
				rebuiltData := []byte(fmt.Sprintf("go-run-rebuild-%d", restart))
				calls := installDevelopmentBuildFakes(t, rebuiltData)
				prepared, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, previousBinary)
				if err != nil {
					t.Fatalf("restart %d: %v", restart, err)
				}
				if len(*calls) != 2 || !strings.HasPrefix((*calls)[1], "go build ") || (*calls)[1] == previousBuildCommand {
					t.Fatalf("restart %d did not produce a fresh transient build: %v", restart, *calls)
				}
				previousBuildCommand = (*calls)[1]
				if prepared == previousBinary || !stagedGoRunBinary(configRoot, prepared) {
					t.Fatalf("restart %d did not rotate staged executable: before=%q after=%q", restart, previousBinary, prepared)
				}
				for path, want := range map[string][]byte{previousBinary: previousData, prepared: rebuiltData} {
					got, err := os.ReadFile(path)
					if err != nil || !bytes.Equal(got, want) {
						t.Fatalf("restart %d replaced executable %q: err=%v", restart, path, err)
					}
				}
				if stored, err := loadGoRunSourceRoot(configRoot); err != nil || stored != sourceRoot {
					t.Fatalf("restart %d lost persisted Go source: got=%q err=%v", restart, stored, err)
				}
				restarted, err := NewSpec(configRoot, prepared, scope, initial.Account)
				if err != nil {
					t.Fatal(err)
				}
				restarted.EnvironmentHash = environmentHash
				if restarted.ID != initial.ID || restarted.ConfigRoot != initial.ConfigRoot || restarted.Binary == initial.Binary || !slices.Equal(Args(restarted), initialArgs) {
					t.Fatalf("restart %d changed persisted service identity: initial=%+v restarted=%+v", restart, initial, restarted)
				}
				if err := verifyInstalledConfigRootOwner(restarted, owner); err != nil {
					t.Fatalf("restart %d rejected original service root: %v", restart, err)
				}
				running = runtimecontrol.RuntimeStatus{PID: 18000 + restart, Managed: true, ServiceID: initial.ID, ServiceScope: string(scope)}
				if running.PID == previousPID {
					t.Fatalf("restart %d retained old PID %d", restart, previousPID)
				}
				if err := ValidateRuntimeOwner(running, true, restarted, "restart"); err != nil {
					t.Fatalf("restart %d rejected matching runtime ownership: %v", restart, err)
				}
				if _, err := LoadEnvironment(configRoot, restarted.EnvironmentHash); err != nil {
					t.Fatalf("restart %d lost environment snapshot: %v", restart, err)
				}
				assertProtected(restart)
				previousBinary, previousData, previousPID = prepared, rebuiltData, running.PID
			}

			alias := filepath.Join(base, "changed-alias")
			if err := os.Symlink(configRoot, alias); err != nil {
				t.Logf("changed-root alias check unavailable: %v", err)
				return
			}
			aliased, err := NewSpec(alias, previousBinary, scope, initial.Account)
			if err != nil {
				t.Fatal(err)
			}
			aliased.EnvironmentHash = environmentHash
			if aliased.ID == initial.ID {
				t.Fatal("config-root alias silently kept old service identity")
			}
			if err := verifyInstalledConfigRootOwner(aliased, owner); err == nil {
				t.Fatal("changed config-root alias adopted original staged service")
			}
			var conflict *RuntimeOwnerConflictError
			if err := ValidateRuntimeOwner(running, true, aliased, "restart"); !errors.As(err, &conflict) || conflict.Kind != RuntimeOwnerOther {
				t.Fatalf("changed alias accepted running service identity: %v", err)
			}
			assertProtected(3)
		})
	}
}
