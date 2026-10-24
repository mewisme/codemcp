//go:build darwin

package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func darwinOwnershipFixture(t *testing.T) (Spec, string, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	home := filepath.Join(base, "home")
	userDir := filepath.Join(home, "Library", "LaunchAgents")
	systemDir := filepath.Join(base, "Library", "LaunchDaemons")
	for _, directory := range []string{userDir, systemDir} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.Join(base, "config")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	return Spec{
		ID: ID(root, ScopeUser), Scope: ScopeUser, ConfigRoot: root,
		Account: Account{HomeDir: home, Username: "testuser", UID: strconv.Itoa(os.Getuid())},
	}, userDir, systemDir
}

func writeDarwinOwnershipPlist(t *testing.T, directory string, spec Spec) string {
	t.Helper()
	path := filepath.Join(directory, "me.mewis."+spec.ID+".plist")
	if err := os.WriteFile(path, []byte(DarwinPlist(spec)), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func stoppedDarwinOwnership(context.Context, string) (string, error) {
	return "", errLaunchdNotLoaded
}

func loadedDarwinOwnershipPrint(path string, spec Spec) string {
	label := "gui/501/me.mewis." + spec.ID
	if spec.Scope == ScopeSystem {
		label = "system/me.mewis." + spec.ID
	}
	var out strings.Builder
	fmt.Fprintf(&out, "%s = {\n\tactive count = 0\n\tpath = %s\n\tstate = waiting\n\tprogram = %s\n\targuments = {\n", label, path, spec.Binary)
	for _, arg := range append([]string{spec.Binary}, Args(spec)...) {
		fmt.Fprintf(&out, "\t\t%s\n", arg)
	}
	out.WriteString("\t}\n\tenvironment = {\n\t\tXPC_SERVICE_NAME => me.mewis.")
	out.WriteString(spec.ID)
	out.WriteString("\n\t}\n}\n")
	return out.String()
}

func TestDarwinInstalledRootOwnershipRejectsStoppedAliasesAcrossScopes(t *testing.T) {
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			requested, userDir, systemDir := darwinOwnershipFixture(t)
			alias := filepath.Join(filepath.Dir(requested.ConfigRoot), "alias")
			if err := os.Symlink(requested.ConfigRoot, alias); err != nil {
				t.Fatal(err)
			}
			owner := Spec{
				ID: ID(alias, scope), Scope: scope, ConfigRoot: alias, Binary: "/opt/bin/cm",
				Account: requested.Account,
			}
			directory := userDir
			if scope == ScopeSystem {
				directory = systemDir
			}
			path := writeDarwinOwnershipPlist(t, directory, owner)
			calls := 0
			err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(_ context.Context, target string) (string, error) {
				calls++
				if !strings.HasSuffix(target, "/me.mewis."+owner.ID) {
					t.Fatalf("wrong launchd target %q", target)
				}
				return "", errLaunchdNotLoaded
			})
			if err == nil || !strings.Contains(err.Error(), owner.ID) || calls != 1 {
				t.Fatalf("stopped alias should be rejected: %v, inspections=%d", err, calls)
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("ownership check modified installed plist: %v", err)
			}
		})
	}
}

func TestDarwinInstalledRootOwnershipAllowsMatchingIDAndDistinctRoots(t *testing.T) {
	requested, userDir, systemDir := darwinOwnershipFixture(t)
	owner := Spec{
		ID: requested.ID, Scope: ScopeUser, ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/cm", Account: requested.Account,
	}
	path := writeDarwinOwnershipPlist(t, userDir, owner)
	printed := loadedDarwinOwnershipPrint(path, owner)
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(context.Context, string) (string, error) {
		return printed, nil
	}); err != nil {
		t.Fatalf("matching installed service rejected: %v", err)
	}
	otherRoot := filepath.Join(filepath.Dir(requested.ConfigRoot), "other")
	if err := os.Mkdir(otherRoot, 0700); err != nil {
		t.Fatal(err)
	}
	owner.ConfigRoot, owner.ID = otherRoot, ID(otherRoot, ScopeUser)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	writeDarwinOwnershipPlist(t, userDir, owner)
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, stoppedDarwinOwnership); err != nil {
		t.Fatalf("distinct installed root rejected: %v", err)
	}
}

func TestDarwinInstalledRootOwnershipMatchesLoadedCurrentAndLegacyServices(t *testing.T) {
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		for _, legacy := range []bool{false, true} {
			name := string(scope) + "-current"
			if legacy {
				name = string(scope) + "-legacy"
			}
			t.Run(name, func(t *testing.T) {
				requested, userDir, systemDir := darwinOwnershipFixture(t)
				otherRoot := filepath.Join(filepath.Dir(requested.ConfigRoot), "other")
				if err := os.Mkdir(otherRoot, 0700); err != nil {
					t.Fatal(err)
				}
				owner := Spec{
					ID: ID(otherRoot, scope), Scope: scope, ConfigRoot: otherRoot,
					Binary: "/opt/bin/cm", EnvironmentHash: "loaded-hash", Account: requested.Account,
				}
				if legacy {
					owner.ID = strings.Replace(owner.ID, "cm-", "chatgpt-mcp-", 1)
					owner.Binary = "/opt/bin/chatgpt-mcp"
				}
				directory := userDir
				target := "gui/" + requested.Account.UID + "/me.mewis." + owner.ID
				if scope == ScopeSystem {
					directory = systemDir
					target = "system/me.mewis." + owner.ID
				}
				path := writeDarwinOwnershipPlist(t, directory, owner)
				calls := 0
				if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(_ context.Context, got string) (string, error) {
					calls++
					if got != target {
						t.Fatalf("target=%q want=%q", got, target)
					}
					return loadedDarwinOwnershipPrint(path, owner), nil
				}); err != nil || calls != 1 {
					t.Fatalf("loaded service rejected: %v; inspected %d times", err, calls)
				}
			})
		}
	}
}

func TestDarwinInstalledRootOwnershipParsesSpaceIndentedLaunchctlPrint(t *testing.T) {
	requested, userDir, systemDir := darwinOwnershipFixture(t)
	owner := Spec{
		ID: requested.ID, Scope: ScopeUser, ConfigRoot: requested.ConfigRoot,
		Binary: "/opt/bin/cm", EnvironmentHash: "hash with spaces", Account: requested.Account,
	}
	path := writeDarwinOwnershipPlist(t, userDir, owner)
	printed := strings.ReplaceAll(loadedDarwinOwnershipPrint(path, owner), "\t", "    ")
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(context.Context, string) (string, error) {
		return printed, nil
	}); err != nil {
		t.Fatalf("native space-indented argv rejected: %v", err)
	}
}

func TestDarwinInstalledRootOwnershipRejectsUnverifiableRuntime(t *testing.T) {
	for _, tc := range []struct {
		name string
		show func(string, Spec) (string, error)
	}{
		{"unavailable", func(string, Spec) (string, error) { return "", errors.New("launchctl permission denied") }},
		{"wrong-path", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\tpath = "+path, "\tpath = /tmp/foreign.plist", 1), nil
		}},
		{"wrong-binary", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\tprogram = "+owner.Binary, "\tprogram = /bin/false", 1), nil
		}},
		{"ambiguous-path", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\tpath = "+path, "\tpath = "+path+"\n\tpath = "+path, 1), nil
		}},
		{"missing-arguments", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\targuments = {", "\tother = {", 1), nil
		}},
		{"stale-config-root-argument", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t"+owner.ConfigRoot+"\n", "\t\t/tmp/foreign-root\n", 1), nil
		}},
		{"stale-service-id-argument", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t"+owner.ID+"\n", "\t\tcm-user-000000000000\n", 1), nil
		}},
		{"stale-environment-hash-argument", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t"+owner.EnvironmentHash+"\n", "\t\tprevious-hash\n", 1), nil
		}},
		{"different-argv0", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t"+owner.Binary+"\n", "\t\t/bin/sh\n", 1), nil
		}},
		{"missing-argv", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t--service-id\n", "", 1), nil
		}},
		{"extra-argv", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\targuments = {\n", "\targuments = {\n\t\t--unexpected\n", 1), nil
		}},
		{"duplicate-arguments", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\n}\n", "\n\targuments = {\n\t}\n}\n", 1), nil
		}},
		{"truncated-output", func(path string, owner Spec) (string, error) {
			return strings.TrimSuffix(loadedDarwinOwnershipPrint(path, owner), "}\n"), nil
		}},
		{"not-native-arguments-format", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\targuments = {", "\targuments = (", 1), nil
		}},
		{"indented-arguments", func(path string, owner Spec) (string, error) {
			return strings.Replace(loadedDarwinOwnershipPrint(path, owner), "\t\t--config-dir\n", "\t--config-dir\n", 1), nil
		}},
		{"nested-fake-path", func(path string, owner Spec) (string, error) {
			out := loadedDarwinOwnershipPrint(path, owner)
			out = strings.Replace(out, "\tpath = "+path+"\n", "", 1)
			return strings.Replace(out, "\tenvironment = {\n", "\tenvironment = {\n\t\tpath = "+path+"\n", 1), nil
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requested, userDir, systemDir := darwinOwnershipFixture(t)
			owner := Spec{ID: requested.ID, Scope: ScopeUser, ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/cm", EnvironmentHash: "current-hash", Account: requested.Account}
			path := writeDarwinOwnershipPlist(t, userDir, owner)
			if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(context.Context, string) (string, error) {
				return tc.show(path, owner)
			}); err == nil {
				t.Fatal("unverifiable live launchd definition accepted")
			}
		})
	}
}

func TestDarwinInstalledRootOwnershipRejectsForgedDefinitions(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(string, Spec) string
	}{
		{"other-label", func(s string, owner Spec) string {
			return strings.Replace(s, "me.mewis."+owner.ID, "me.mewis.cm-user-000000000000", 1)
		}},
		{"different-id", func(s string, owner Spec) string {
			return strings.Replace(s, "<string>"+owner.ID+"</string>", "<string>cm-user-000000000000</string>", 1)
		}},
		{"unowned-root", func(s string, owner Spec) string {
			return strings.Replace(s, "<string>"+owner.ConfigRoot+"</string>", "<string>/tmp/different</string>", 1)
		}},
		{"unexpected-key", func(s string, _ Spec) string {
			return strings.Replace(s, "<key>RunAtLoad</key>", "<key>Program</key><string>/bin/sh</string><key>RunAtLoad</key>", 1)
		}},
		{"malformed-xml", func(s string, _ Spec) string { return strings.TrimSuffix(s, "</plist>\n") }},
		{"wrong-command", func(s string, _ Spec) string {
			return strings.Replace(s, "<string>run</string>", "<string>stop</string>", 1)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requested, userDir, systemDir := darwinOwnershipFixture(t)
			owner := Spec{ID: requested.ID, Scope: ScopeUser, ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/cm", Account: requested.Account}
			path := writeDarwinOwnershipPlist(t, userDir, owner)
			if err := os.WriteFile(path, []byte(tc.change(DarwinPlist(owner), owner)), 0600); err != nil {
				t.Fatal(err)
			}
			if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, stoppedDarwinOwnership); err == nil {
				t.Fatal("forged managed definition accepted")
			}
		})
	}
}

func TestDarwinInstalledRootOwnershipRejectsSymlinkDefinitionsAndDirectories(t *testing.T) {
	requested, userDir, systemDir := darwinOwnershipFixture(t)
	owner := Spec{ID: requested.ID, Scope: ScopeUser, ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/cm", Account: requested.Account}
	path := filepath.Join(userDir, "me.mewis."+owner.ID+".plist")
	external := filepath.Join(t.TempDir(), "external.plist")
	if err := os.WriteFile(external, []byte(DarwinPlist(owner)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, path); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, stoppedDarwinOwnership); err == nil {
		t.Fatal("symlink plist accepted")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "agents")
	if err := os.Rename(userDir, other); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, userDir); err != nil {
		t.Fatal(err)
	}
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, stoppedDarwinOwnership); err == nil {
		t.Fatal("symlink launch agents directory accepted")
	}
}

func TestDarwinInstalledRootOwnershipSkipsOtherSystemAccount(t *testing.T) {
	requested, userDir, systemDir := darwinOwnershipFixture(t)
	other := Spec{ID: ID(requested.ConfigRoot, ScopeSystem), Scope: ScopeSystem, ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/cm", Account: Account{Username: "someoneelse"}}
	writeDarwinOwnershipPlist(t, systemDir, other)
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, func(context.Context, string) (string, error) {
		t.Fatal("probed foreign account's system daemon")
		return "", nil
	}); err != nil {
		t.Fatalf("foreign account daemon should be excluded: %v", err)
	}
}

func TestDarwinInstalledRootOwnershipRejectsLegacyStoppedAlias(t *testing.T) {
	requested, userDir, systemDir := darwinOwnershipFixture(t)
	owner := Spec{
		ID: strings.Replace(requested.ID, "cm-", "chatgpt-mcp-", 1), Scope: ScopeUser,
		ConfigRoot: requested.ConfigRoot, Binary: "/opt/bin/chatgpt-mcp", Account: requested.Account,
	}
	writeDarwinOwnershipPlist(t, userDir, owner)
	if err := checkInstalledDarwinConfigRootOwnership(requested, userDir, systemDir, stoppedDarwinOwnership); err == nil || !strings.Contains(err.Error(), owner.ID) {
		t.Fatalf("legacy stopped root owner not rejected: %v", err)
	}
}
