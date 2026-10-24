//go:build linux

package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstalledLinuxRootOwnershipRejectsStoppedAliasWithoutRekeying(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	config := filepath.Join(base, "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(config, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	userUnits := filepath.Join(base, "user-units")
	systemUnits := filepath.Join(base, "system-units")
	for _, dir := range []string{userUnits, systemUnits} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	dirs := map[Scope]string{ScopeUser: userUnits, ScopeSystem: systemUnits}
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			owner := Spec{ID: ID(config, scope), Scope: scope, ConfigRoot: config, Binary: filepath.Join(base, "cm"), EnvironmentHash: "unchanged", Account: Account{Username: "fixture-user"}}
			dir := dirs[scope]
			path := filepath.Join(dir, owner.ID+".service")
			data := []byte(LinuxUnit(owner))
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			selected := Spec{ID: ID(alias, ScopeUser), Scope: ScopeUser, ConfigRoot: alias}
			if err := checkInstalledLinuxRootOwnership(selected, dirs); err == nil || !strings.Contains(err.Error(), owner.ID) {
				t.Fatalf("installed stopped %s alias was not rejected: %v", scope, err)
			}
			if stored, err := os.ReadFile(path); err != nil || string(stored) != string(data) {
				t.Fatalf("installed unit changed: data=%q err=%v", stored, err)
			}
			if err := checkInstalledLinuxRootOwnership(owner, dirs); err != nil {
				t.Fatalf("original installed ID rejected: %v", err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestInstalledLinuxRootOwnershipFailsClosedOnTamperedDefinition(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir := t.TempDir()
	config := filepath.Join(t.TempDir(), "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	owner := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config, Binary: filepath.Join(t.TempDir(), "cm")}
	path := filepath.Join(dir, owner.ID+".service")
	for _, content := range []string{
		strings.Replace(LinuxUnit(owner), "NoNewPrivileges=true", "NoNewPrivileges=false", 1),
		"[Service]\nExecStart=/tmp/other\n",
	} {
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if err := checkInstalledLinuxRootOwnership(owner, map[Scope]string{ScopeUser: dir}); err == nil {
			t.Fatal("tampered owned unit was accepted")
		}
	}
}

func TestInstalledLinuxRootOwnershipRejectsHistoricalStoppedAlias(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	config := filepath.Join(t.TempDir(), "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	legacyID := strings.Replace(ID(config, ScopeUser), "cm-user-", "chatgpt-mcp-user-", 1)
	legacy := Spec{ID: legacyID, Scope: ScopeUser, ConfigRoot: config, Binary: filepath.Join(t.TempDir(), "cm")}
	unit := strings.Replace(LinuxUnit(legacy), "Description=CodeMCP managed runtime", "Description=ChatGPT MCP managed runtime", 1)
	if err := os.WriteFile(filepath.Join(dir, legacyID+".service"), []byte(unit), 0600); err != nil {
		t.Fatal(err)
	}
	selected := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config}
	if err := checkInstalledLinuxRootOwnership(selected, map[Scope]string{ScopeUser: dir}); err == nil || !strings.Contains(err.Error(), legacyID) {
		t.Fatalf("historical installed unit was missed or automatically rekeyed: %v", err)
	}
}

func TestInstalledLinuxRootOwnershipRejectsSystemdDropIns(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		for _, prefix := range []string{"cm", "chatgpt-mcp"} {
			for _, suffix := range []string{"exact", "prefix"} {
				t.Run(string(scope)+"/"+prefix+"/"+suffix, func(t *testing.T) {
					base := t.TempDir()
					config := filepath.Join(base, "installed")
					requested := filepath.Join(base, "requested")
					for _, path := range []string{config, requested} {
						if err := os.Mkdir(path, 0700); err != nil {
							t.Fatal(err)
						}
					}
					units := filepath.Join(base, "systemd", string(scope))
					if err := os.MkdirAll(units, 0700); err != nil {
						t.Fatal(err)
					}
					id := strings.Replace(ID(config, scope), "cm-", prefix+"-", 1)
					owner := Spec{ID: id, Scope: scope, ConfigRoot: config, Binary: filepath.Join(base, "cm"), Account: Account{Username: "fixture-user"}}
					unit := LinuxUnit(owner)
					if prefix == "chatgpt-mcp" {
						unit = strings.Replace(unit, "Description=CodeMCP managed runtime", "Description=ChatGPT MCP managed runtime", 1)
					}
					unitPath := filepath.Join(units, id+".service")
					if err := os.WriteFile(unitPath, []byte(unit), 0600); err != nil {
						t.Fatal(err)
					}
					selected := Spec{ID: ID(requested, ScopeUser), Scope: ScopeUser, ConfigRoot: requested}
					dirs := map[Scope]string{scope: units}
					if err := checkInstalledLinuxRootOwnership(selected, dirs); err != nil {
						t.Fatalf("valid stopped unit rejected: %v", err)
					}
					dropInName := id + ".service.d"
					if suffix == "prefix" {
						dropInName = prefix + "-" + string(scope) + "-.service.d"
					}
					dropIn := filepath.Join(units, dropInName)
					if err := os.Mkdir(dropIn, 0700); err != nil {
						t.Fatal(err)
					}
					if err := checkInstalledLinuxRootOwnership(selected, dirs); err != nil {
						t.Fatalf("empty drop-in directory rejected: %v", err)
					}
					conf := filepath.Join(dropIn, "override.conf")
					if err := os.WriteFile(conf, []byte("[Service]\nExecStart=\nExecStart=/tmp/other\n"), 0600); err != nil {
						t.Fatal(err)
					}
					if err := checkInstalledLinuxRootOwnership(selected, dirs); err == nil || !strings.Contains(err.Error(), "unverified systemd drop-in") {
						t.Fatalf("ExecStart override accepted: %v", err)
					}
					if stored, err := os.ReadFile(unitPath); err != nil || string(stored) != unit {
						t.Fatalf("installed unit changed: err=%v", err)
					}
				})
			}
		}
	}
}

func TestInstalledLinuxRootOwnershipDropInWithoutUnitAndUnrelatedNames(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	config := filepath.Join(base, "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "units")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	owner := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config}
	dirs := map[Scope]string{ScopeUser: dir}
	for _, name := range []string{"other-user-123456789abc.service.d", "cm-user-123456789abc.timer.d"} {
		path := filepath.Join(dir, name)
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "override.conf"), []byte("[Service]\nExecStart=/tmp/other\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := checkInstalledLinuxRootOwnership(owner, dirs); err != nil {
		t.Fatalf("unrelated unit names should not fail ownership: %v", err)
	}
	dropIn := filepath.Join(dir, owner.ID+".service.d")
	if err := os.Mkdir(dropIn, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropIn, "override.conf"), []byte("[Service]\nExecStart=/tmp/other\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledLinuxRootOwnership(owner, dirs); err == nil || !strings.Contains(err.Error(), owner.ID) {
		t.Fatalf("orphaned managed drop-in accepted: %v", err)
	}
	if err := os.RemoveAll(dropIn); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "other-user-123456789abc.service.d"), dropIn); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	if err := checkInstalledLinuxRootOwnership(owner, dirs); err == nil {
		t.Fatal("symlinked managed drop-in was accepted")
	}
	if err := os.Remove(dropIn); err != nil {
		t.Fatal(err)
	}
	prefixDropIn := filepath.Join(dir, "cm-user-.service.d")
	if err := os.Mkdir(prefixDropIn, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(prefixDropIn, "override.conf"), []byte("[Service]\nExecStart=/tmp/other\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledLinuxRootOwnership(owner, dirs); err == nil || !strings.Contains(err.Error(), "unverified systemd drop-in") {
		t.Fatalf("requested unit prefix override without base unit accepted: %v", err)
	}
}
