//go:build linux

package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func fakeLinuxUnitShow(dirs map[Scope]string) installedLinuxShow {
	return func(ctx context.Context, args ...string) (string, error) {
		scope := ScopeSystem
		if len(args) > 0 && args[0] == "--user" {
			scope = ScopeUser
			args = args[1:]
		}
		if len(args) != 10 || args[0] != "--no-pager" || args[1] != "show" {
			return "", fmt.Errorf("unexpected systemctl arguments: %v", args)
		}
		root, err := os.OpenRoot(dirs[scope])
		if err != nil {
			return "", err
		}
		parsed, err := parseInstalledLinuxUnit(root, args[2], scope)
		_ = root.Close()
		if err != nil {
			return "", err
		}
		return fakeLinuxShowProperties(parsed, filepath.Join(dirs[scope], args[2])), nil
	}
}

func fakeLinuxShowProperties(spec Spec, fragment string) string {
	return strings.Join([]string{
		"Id=" + spec.ID + ".service",
		"LoadState=loaded",
		"FragmentPath=" + fragment,
		"DropInPaths=",
		"ExecStart={ path=" + spec.Binary + " ; argv[]=" + strings.Join(append([]string{spec.Binary}, Args(spec)...), " ") + " ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }",
		"Transient=no",
		"NeedDaemonReload=no",
	}, "\n") + "\n"
}

func TestParseInstalledLinuxUnitQuotedPaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		for _, historical := range []bool{false, true} {
			name := string(scope)
			if historical {
				name += "/historical"
			}
			t.Run(name, func(t *testing.T) {
				base := t.TempDir()
				rootPath := filepath.Join(base, `configuration\backslash "quoted"`)
				id := ID(rootPath, scope)
				if historical {
					id = strings.Replace(id, "cm-", "chatgpt-mcp-", 1)
				}
				spec := Spec{ID: id, Scope: scope, ConfigRoot: rootPath, Binary: filepath.Join(base, `binary\path "quoted"`), EnvironmentHash: `escaped\hash"value`, Account: Account{Username: "fixture-user", GID: "123"}}
				unit := LinuxUnit(spec)
				if historical {
					unit = strings.Replace(unit, "Description=CodeMCP managed runtime", "Description=ChatGPT MCP managed runtime", 1)
				}
				dir := t.TempDir()
				filename := id + ".service"
				if err := os.WriteFile(filepath.Join(dir, filename), []byte(unit), 0600); err != nil {
					t.Fatal(err)
				}
				root, err := os.OpenRoot(dir)
				if err != nil {
					t.Fatal(err)
				}
				defer root.Close()
				parsed, err := parseInstalledLinuxUnit(root, filename, scope)
				if err != nil {
					t.Fatalf("generated unit with escapes rejected: %v", err)
				}
				if parsed.ID != spec.ID || parsed.Binary != spec.Binary || parsed.ConfigRoot != spec.ConfigRoot || parsed.EnvironmentHash != spec.EnvironmentHash {
					t.Fatalf("escaped unit parsed incorrectly: %+v", parsed)
				}
				if scope == ScopeSystem && !reflect.DeepEqual(parsed.Account, spec.Account) {
					t.Fatalf("system account changed: %+v", parsed.Account)
				}
				invalid := strings.Replace(unit, `\\`, `\x5c`, 1)
				if invalid == unit {
					t.Fatal("fixture did not include a backslash escape")
				}
				if err := os.WriteFile(filepath.Join(dir, filename), []byte(invalid), 0600); err != nil {
					t.Fatal(err)
				}
				if _, err := parseInstalledLinuxUnit(root, filename, scope); err == nil {
					t.Fatal("noncanonical unit escape was accepted")
				}
			})
		}
	}
}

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
			if err := checkInstalledLinuxRootOwnershipWithShow(selected, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), owner.ID) {
				t.Fatalf("installed stopped %s alias was not rejected: %v", scope, err)
			}
			if stored, err := os.ReadFile(path); err != nil || string(stored) != string(data) {
				t.Fatalf("installed unit changed: data=%q err=%v", stored, err)
			}
			if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err != nil {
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
		dirs := map[Scope]string{ScopeUser: dir}
		if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err == nil {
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
	dirs := map[Scope]string{ScopeUser: dir}
	if err := checkInstalledLinuxRootOwnershipWithShow(selected, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), legacyID) {
		t.Fatalf("historical installed unit was missed or automatically rekeyed: %v", err)
	}
}

func TestInstalledLinuxRootOwnershipChecksLoadedSystemdDefinition(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			base := t.TempDir()
			config := filepath.Join(base, "config")
			if err := os.Mkdir(config, 0700); err != nil {
				t.Fatal(err)
			}
			spec := Spec{ID: ID(config, scope), Scope: scope, ConfigRoot: config, Binary: filepath.Join(base, "cm"), EnvironmentHash: "hash", Account: Account{Username: "fixture-user"}}
			dir := filepath.Join(base, "units")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			unit := filepath.Join(dir, spec.ID+".service")
			if err := os.WriteFile(unit, []byte(LinuxUnit(spec)), 0600); err != nil {
				t.Fatal(err)
			}
			dirs := map[Scope]string{scope: dir}
			good := fakeLinuxShowProperties(spec, unit)
			for _, tc := range []struct {
				name string
				show string
				err  error
				want bool
			}{
				{"inactive", good + "ActiveState=inactive\n", nil, true},
				{"active", good + "ActiveState=active\n", nil, true},
				{"reordered extra metadata", strings.Replace(good, "ignore_errors=no ; start_time=[n/a]", "start_time=[n/a] ; ignore_errors=false", 1), nil, true},
				{"adjacent metadata separator", strings.Replace(good, " ; start_time=[n/a]", ";start_time=[n/a]", 1), nil, true},
				{"adjacent argv separator", strings.Replace(good, " ; ignore_errors=no", ";ignore_errors=no", 1), nil, true},
				{"spaced metadata separator", strings.Replace(good, " ; start_time=[n/a]", "  ;  start_time=[n/a]", 1), nil, true},
				{"crlf", strings.ReplaceAll(good, "\n", "\r\n"), nil, true},
				{"manager offline", "", errors.New("no user bus"), false},
				{"not loaded", strings.Replace(good, "LoadState=loaded", "LoadState=not-found", 1), nil, false},
				{"transient", strings.Replace(good, "Transient=no", "Transient=yes", 1), nil, false},
				{"run drop-in", strings.Replace(good, "DropInPaths=", "DropInPaths=/run/systemd/system/"+spec.ID+".service.d/override.conf", 1), nil, false},
				{"manager stale", strings.Replace(good, "NeedDaemonReload=no", "NeedDaemonReload=yes", 1), nil, false},
				{"wrong fragment", strings.Replace(good, "FragmentPath="+unit, "FragmentPath=/run/systemd/system/"+spec.ID+".service", 1), nil, false},
				{"wrong unit", strings.Replace(good, "Id="+spec.ID, "Id=other", 1), nil, false},
				{"changed exec", strings.Replace(good, "argv[]="+spec.Binary, "argv[]=/tmp/other", 1), nil, false},
				{"changed argv after semicolon", strings.Replace(good, " ; ignore_errors=no", " --unexpected;ignore_errors=no", 1), nil, false},
				{"changed executable", strings.Replace(good, "path="+spec.Binary, "path=/tmp/other", 1), nil, false},
				{"ignored errors", strings.Replace(good, "ignore_errors=no", "ignore_errors=yes", 1), nil, false},
				{"privileged exec flags", strings.Replace(good, "ignore_errors=no", "ignore_errors=no ; flags=full-privileges", 1), nil, false},
				{"nonprivileged flags metadata", strings.Replace(good, "ignore_errors=no", "ignore_errors=no ; flags=none", 1), nil, true},
				{"two execs", strings.Replace(good, "status=0/0 }", "status=0/0 } { path=/tmp/other }", 1), nil, false},
				{"extra argv whitespace", strings.Replace(good, " ; ignore_errors=no", "   ; ignore_errors=no", 1), nil, false},
				{"oversized response", good + strings.Repeat("x", 64*1024), nil, false},
				{"duplicate property", good + "LoadState=loaded\n", nil, false},
				{"omitted identity", strings.Replace(good, "Id="+spec.ID+".service\n", "", 1), nil, false},
				{"omitted reload", strings.Replace(good, "NeedDaemonReload=no\n", "", 1), nil, false},
				{"unparseable show", "hello", nil, false},
			} {
				t.Run(tc.name, func(t *testing.T) {
					calls := 0
					show := func(ctx context.Context, args ...string) (string, error) {
						calls++
						if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 5*time.Second {
							t.Fatalf("unbounded systemd show context")
						}
						want := []string{"--no-pager", "show", spec.ID + ".service", "--property=Id", "--property=LoadState", "--property=FragmentPath", "--property=DropInPaths", "--property=ExecStart", "--property=Transient", "--property=NeedDaemonReload"}
						if scope == ScopeUser {
							want = append([]string{"--user"}, want...)
						}
						if !reflect.DeepEqual(args, want) {
							t.Fatalf("unexpected systemctl argv: %q", args)
						}
						return tc.show, tc.err
					}
					err := checkInstalledLinuxRootOwnershipWithShow(spec, dirs, show)
					if (err == nil) != tc.want || calls != 1 {
						t.Fatalf("accepted=%v, want=%v, calls=%d: %v", err == nil, tc.want, calls, err)
					}
				})
			}
		})
	}
}

func TestInstalledLinuxRootOwnershipRejectsAmbiguousSystemdArguments(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		for _, tc := range []struct {
			name   string
			binary string
			root   string
			hash   string
		}{
			{name: "binary with spaces", binary: "cm executable", root: "config"},
			{name: "root with spaces", binary: "cm", root: "config root"},
			{name: "binary with escaped characters", binary: `cm\name`, root: "config"},
			{name: "root with escaped characters", binary: "cm", root: `config\name`},
			{name: "hash with semicolon", binary: "cm", root: "config", hash: "abc;def"},
		} {
			t.Run(string(scope)+"/"+tc.name, func(t *testing.T) {
				base := t.TempDir()
				config := filepath.Join(base, tc.root)
				if err := os.Mkdir(config, 0700); err != nil {
					t.Fatal(err)
				}
				spec := Spec{ID: ID(config, scope), Scope: scope, ConfigRoot: config, Binary: filepath.Join(base, tc.binary), EnvironmentHash: tc.hash, Account: Account{Username: "fixture-user"}}
				dir := t.TempDir()
				if err := os.WriteFile(filepath.Join(dir, spec.ID+".service"), []byte(LinuxUnit(spec)), 0600); err != nil {
					t.Fatal(err)
				}
				dirs := map[Scope]string{scope: dir}
				if err := checkInstalledLinuxRootOwnershipWithShow(spec, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), "loaded unit") {
					t.Fatalf("lossy systemctl argv serialization accepted: %v", err)
				}
			})
		}
	}
}

func TestInstalledLinuxRootOwnershipSkipsManagerWithoutManagedUnits(t *testing.T) {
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
	spec := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config}
	show := func(context.Context, ...string) (string, error) {
		t.Fatal("systemctl should not be called for a fresh root")
		return "", nil
	}
	if err := checkInstalledLinuxRootOwnershipWithShow(spec, map[Scope]string{ScopeUser: dir}, show); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledLinuxRootOwnershipWithShow(spec, map[Scope]string{ScopeUser: dir}, nil); err != nil {
		t.Fatalf("a fresh root must not require a running manager: %v", err)
	}
}

func TestInstalledLinuxSystemdOutputIsBounded(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var output installedLinuxOutput
	if count, err := output.Write(make([]byte, 64*1024)); err != nil || count != 64*1024 {
		t.Fatalf("valid sized output rejected: %d, %v", count, err)
	}
	if _, err := output.Write([]byte("overflow")); err == nil || output.Len() != 64*1024 {
		t.Fatal("unbounded systemctl output")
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
					if err := checkInstalledLinuxRootOwnershipWithShow(selected, dirs, fakeLinuxUnitShow(dirs)); err != nil {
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
					if err := checkInstalledLinuxRootOwnershipWithShow(selected, dirs, fakeLinuxUnitShow(dirs)); err != nil {
						t.Fatalf("empty drop-in directory rejected: %v", err)
					}
					conf := filepath.Join(dropIn, "override.conf")
					if err := os.WriteFile(conf, []byte("[Service]\nExecStart=\nExecStart=/tmp/other\n"), 0600); err != nil {
						t.Fatal(err)
					}
					if err := checkInstalledLinuxRootOwnershipWithShow(selected, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), "unverified systemd drop-in") {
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
	if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err != nil {
		t.Fatalf("unrelated unit names should not fail ownership: %v", err)
	}
	dropIn := filepath.Join(dir, owner.ID+".service.d")
	if err := os.Mkdir(dropIn, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropIn, "override.conf"), []byte("[Service]\nExecStart=/tmp/other\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), owner.ID) {
		t.Fatalf("orphaned managed drop-in accepted: %v", err)
	}
	if err := os.RemoveAll(dropIn); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "other-user-123456789abc.service.d"), dropIn); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err == nil {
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
	if err := checkInstalledLinuxRootOwnershipWithShow(owner, dirs, fakeLinuxUnitShow(dirs)); err == nil || !strings.Contains(err.Error(), "unverified systemd drop-in") {
		t.Fatalf("requested unit prefix override without base unit accepted: %v", err)
	}
}
