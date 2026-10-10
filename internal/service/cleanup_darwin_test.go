//go:build darwin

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
)

func brokenLaunchdFixture(t *testing.T, legacy bool) (ServiceCleanupOptions, string, Spec) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	home := t.TempDir()
	configRoot := filepath.Join(home, ".config", "cm")
	id := ID(configRoot, ScopeUser)
	name := "cm"
	if legacy {
		id = strings.Replace(id, "cm-user-", "chatgpt-mcp-user-", 1)
		name = "chatgpt-mcp"
	}
	spec := Spec{
		ID: id, Scope: ScopeUser, ConfigRoot: configRoot,
		Binary:          filepath.Join(configRoot, "runtime", "bin", "missing", name),
		EnvironmentHash: "previous", Account: Account{HomeDir: home},
	}
	path := darwinPlistPath(spec)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(DarwinPlist(spec)), 0600); err != nil {
		t.Fatal(err)
	}
	return ServiceCleanupOptions{HomeDir: home, CurrentServiceID: ID(filepath.Join(home, ".cm"), ScopeUser)}, path, spec
}

func fakeLaunchdNotLoaded(context.Context, string) (string, error) {
	return "", errLaunchdNotLoaded
}

func launchdWaiting(path, binary string) string {
	return fmt.Sprintf("gui/501/me.mewis.service = {\n    active count = 0\n    path = %s\n    state = waiting\n    program = %s\n}\n", path, binary)
}

func noLaunchdMutations(t *testing.T) launchdExecute {
	t.Helper()
	return func(context.Context, ...string) error {
		t.Fatal("unsafe cleanup invoked launchctl mutation")
		return nil
	}
}

func TestBrokenLaunchdDryRunDiscoversCurrentAndReleasedDefinition(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "current"
		if legacy {
			name = "released024"
		}
		t.Run(name, func(t *testing.T) {
			options, path, spec := brokenLaunchdFixture(t, legacy)
			shows := 0
			results, err := cleanupBrokenDarwinDefinitions(t.Context(), options, func(_ context.Context, target string) (string, error) {
				shows++
				if !strings.HasSuffix(target, "/me.mewis."+spec.ID) {
					t.Fatalf("wrong launchd target %q", target)
				}
				return launchdWaiting(path, spec.Binary), nil
			}, noLaunchdMutations(t))
			if err != nil || len(results) != 1 || results[0].ID != spec.ID || results[0].Removed ||
				results[0].Scope != ScopeUser || results[0].ConfigRoot != spec.ConfigRoot ||
				!strings.Contains(results[0].Reason, "no longer exists") {
				t.Fatalf("dry run result=%+v err=%v", results, err)
			}
			if shows != 1 {
				t.Fatalf("dry run inspected %d times", shows)
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("dry run removed plist: %v", err)
			}
		})
	}
}

func TestBrokenLaunchdApplyBootsOutOnlySelectedInactiveTarget(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, true)
	options.Apply, options.ServiceID = true, spec.ID
	var calls [][]string
	bootedOut := false
	shows := 0
	results, err := cleanupBrokenDarwinDefinitions(t.Context(), options, func(context.Context, string) (string, error) {
		shows++
		if bootedOut {
			return "", errLaunchdNotLoaded
		}
		return launchdWaiting(path, spec.Binary), nil
	}, func(_ context.Context, args ...string) error {
		calls = append(calls, append([]string(nil), args...))
		bootedOut = true
		return nil
	})
	if err != nil || len(results) != 1 || !results[0].Removed {
		t.Fatalf("apply result=%+v err=%v", results, err)
	}
	want := [][]string{{"bootout", "gui/" + fmt.Sprint(os.Getuid()) + "/me.mewis." + spec.ID}}
	if !reflect.DeepEqual(calls, want) || shows != 3 {
		t.Fatalf("launchctl calls=%v inspections=%d want=%v", calls, shows, want)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("verified plist still exists: %v", err)
	}
}

func TestBrokenLaunchdApplyUnloadedRequiresNoBootout(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply, options.ServiceID = true, spec.ID
	result, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t))
	if err != nil || len(result) != 1 || !result[0].Removed {
		t.Fatalf("unloaded apply result=%+v err=%v", result, err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unloaded plist still exists: %v", err)
	}
}

func TestBrokenLaunchdRejectsActiveAmbiguousOrForeignJobs(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply, options.ServiceID = true, spec.ID
	base := launchdWaiting(path, spec.Binary)
	for _, tc := range []struct {
		name   string
		output string
		err    error
	}{
		{"running", strings.Replace(base, "state = waiting", "state = running", 1), nil},
		{"has-pid", strings.Replace(base, "state = waiting", "state = waiting\n    pid = 123", 1), nil},
		{"active-count", strings.Replace(base, "active count = 0", "active count = 1", 1), nil},
		{"other-definition", strings.Replace(base, "path = "+path, "path = /tmp/other.plist", 1), nil},
		{"other-executable", strings.Replace(base, "program = "+spec.Binary, "program = /tmp/other", 1), nil},
		{"missing-executable", strings.Replace(base, "program = "+spec.Binary, "", 1), nil},
		{"unknown-state", strings.Replace(base, "state = waiting", "state = spawn scheduled", 1), nil},
		{"no-active-count", strings.Replace(base, "active count = 0", "", 1), nil},
		{"duplicate-state", strings.Replace(base, "state = waiting", "state = waiting\n    state = waiting", 1), nil},
		{"launchctl-failure", "", errors.New("launchctl permission denied")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := cleanupBrokenDarwinDefinitions(t.Context(), options, func(context.Context, string) (string, error) {
				return tc.output, tc.err
			}, noLaunchdMutations(t))
			if err == nil {
				t.Fatal("unsafe launchd state should be rejected")
			}
			if _, err := os.Lstat(path); err != nil {
				t.Fatalf("unsafe cleanup removed plist: %v", err)
			}
		})
	}
}

func TestBrokenLaunchdRejectsInvalidOwnershipOrSymlinks(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, true)
	options.Apply, options.ServiceID = true, spec.ID
	baseline := DarwinPlist(spec)
	cases := []struct {
		name   string
		change func(string) string
	}{
		{"spoofed-id", func(s string) string {
			return strings.Replace(s, "<string>"+spec.ID+"</string>", "<string>cm-user-000000000000</string>", 1)
		}},
		{"foreign-binary", func(s string) string { return strings.Replace(s, "/missing/chatgpt-mcp", "/missing/not-codemcp", 1) }},
		{"unowned-root-hash", func(s string) string {
			return strings.Replace(s, "<string>"+spec.ConfigRoot+"</string>", "<string>"+filepath.Join(options.HomeDir, "other")+"</string>", 1)
		}},
		{"unexpected-key", func(s string) string {
			return strings.Replace(s, "<key>RunAtLoad</key>", "<key>Program</key><string>/bin/sh</string><key>RunAtLoad</key>", 1)
		}},
		{"malformed-xml", func(s string) string { return strings.Replace(s, "</plist>", "", 1) }},
		{"noncanonical-args", func(s string) string { return strings.Replace(s, "<string>run</string>", "<string>stop</string>", 1) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.change(baseline)), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t))
			if err == nil {
				t.Fatal("unowned definition should not be removable")
			}
			if _, err := os.Lstat(path); err != nil {
				t.Fatalf("unsafe cleanup removed plist: %v", err)
			}
		})
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	external := filepath.Join(t.TempDir(), "external.plist")
	if err := os.WriteFile(external, []byte(baseline), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, path); err != nil {
		t.Fatal(err)
	}
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t)); err == nil {
		t.Fatal("symlink definition should not be removable")
	}
	if content, err := os.ReadFile(external); err != nil || string(content) != baseline {
		t.Fatalf("symlink destination changed: %q %v", content, err)
	}
}

func TestBrokenLaunchdRequiresSpecificIDAndSkipsCurrent(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply = true
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, nil, nil); err == nil || !strings.Contains(err.Error(), "--service-id") {
		t.Fatalf("bulk apply allowed: %v", err)
	}
	options.ServiceID = "cm-user-../../another"
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, nil, nil); err == nil {
		t.Fatal("invalid service ID accepted")
	}
	options.ServiceID, options.CurrentServiceID = spec.ID, spec.ID
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t)); err == nil {
		t.Fatal("current service could be deleted")
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("current service definition was removed: %v", err)
	}
}

func TestBrokenLaunchdRevalidatesBeforeMutation(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply, options.ServiceID = true, spec.ID
	shows := 0
	_, err := cleanupBrokenDarwinDefinitions(t.Context(), options, func(context.Context, string) (string, error) {
		shows++
		if shows == 1 {
			return launchdWaiting(path, spec.Binary), nil
		}
		return strings.Replace(launchdWaiting(path, spec.Binary), "state = waiting", "state = running", 1), nil
	}, noLaunchdMutations(t))
	if err == nil || !strings.Contains(err.Error(), "changed during cleanup") {
		t.Fatalf("changed runtime state not detected: %v", err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("changed state removed plist: %v", err)
	}
}

func TestBrokenLaunchdPreservesPlistOnBootoutFailureOrConcurrentChange(t *testing.T) {
	for _, kind := range []string{"bootout-failed", "still-loaded", "replaced", "symlink-replaced"} {
		t.Run(kind, func(t *testing.T) {
			options, path, spec := brokenLaunchdFixture(t, false)
			options.Apply, options.ServiceID = true, spec.ID
			bootout := false
			_, err := cleanupBrokenDarwinDefinitions(t.Context(), options, func(context.Context, string) (string, error) {
				if bootout && kind != "still-loaded" {
					return "", errLaunchdNotLoaded
				}
				return launchdWaiting(path, spec.Binary), nil
			}, func(_ context.Context, args ...string) error {
				if !reflect.DeepEqual(args, []string{"bootout", "gui/" + fmt.Sprint(os.Getuid()) + "/me.mewis." + spec.ID}) {
					t.Fatalf("unexpected launchctl mutation: %v", args)
				}
				if kind == "bootout-failed" {
					return errors.New("launchctl bootout failed")
				}
				bootout = true
				if kind == "replaced" || kind == "symlink-replaced" {
					if err := os.Remove(path); err != nil {
						return err
					}
					if kind == "replaced" {
						return os.WriteFile(path, []byte(DarwinPlist(spec)), 0600)
					}
					external := filepath.Join(t.TempDir(), "external.plist")
					if err := os.WriteFile(external, []byte("external"), 0600); err != nil {
						return err
					}
					return os.Symlink(external, path)
				}
				return nil
			})
			if err == nil {
				t.Fatal("unsafe cleanup did not stop after launchd failure or changed plist")
			}
			if _, err := os.Lstat(path); err != nil {
				t.Fatalf("failed cleanup lost plist: %v", err)
			}
		})
	}
}

func TestBrokenLaunchdRunnableExecutableIsNotBroken(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply, options.ServiceID = true, spec.ID
	if err := os.MkdirAll(filepath.Dir(spec.Binary), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(spec.Binary, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t)); err == nil {
		t.Fatal("runnable service definition was deleted")
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("runnable service definition removed: %v", err)
	}
}

func TestBrokenLaunchdApplyDoesNotRemoveOtherManagedID(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	otherRoot := filepath.Join(options.HomeDir, ".config", "legacy")
	other := Spec{
		ID: ID(otherRoot, ScopeUser), Scope: ScopeUser, ConfigRoot: otherRoot,
		Binary:  filepath.Join(otherRoot, "runtime", "bin", "missing", "cm"),
		Account: spec.Account,
	}
	otherPath := darwinPlistPath(other)
	if err := os.WriteFile(otherPath, []byte(DarwinPlist(other)), 0600); err != nil {
		t.Fatal(err)
	}
	options.Apply, options.ServiceID = true, spec.ID
	results, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t))
	if err != nil || len(results) != 1 || results[0].ID != spec.ID {
		t.Fatalf("selected cleanup result=%+v err=%v", results, err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("selected plist still present: %v", err)
	}
	if _, err := os.Lstat(otherPath); err != nil {
		t.Fatalf("unselected plist was modified: %v", err)
	}
}

func TestBrokenLaunchdRejectsSymlinkLaunchAgentsDirectory(t *testing.T) {
	options, path, spec := brokenLaunchdFixture(t, false)
	options.Apply, options.ServiceID = true, spec.ID
	directory := filepath.Dir(path)
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.Rename(directory, elsewhere); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, directory); err != nil {
		t.Fatal(err)
	}
	if _, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t)); err == nil {
		t.Fatal("symlink LaunchAgents directory accepted")
	}
	if _, err := os.Lstat(filepath.Join(elsewhere, filepath.Base(path))); err != nil {
		t.Fatalf("external directory contents changed: %v", err)
	}
}

func TestBrokenLaunchdNonExecutableBinaryIsBroken(t *testing.T) {
	options, _, spec := brokenLaunchdFixture(t, false)
	if err := os.MkdirAll(filepath.Dir(spec.Binary), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(spec.Binary, []byte("#!/bin/sh\nexit 0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	results, err := cleanupBrokenDarwinDefinitions(t.Context(), options, fakeLaunchdNotLoaded, noLaunchdMutations(t))
	if err != nil || len(results) != 1 || results[0].Reason != "executable is not runnable" {
		t.Fatalf("non-executable plist result=%+v err=%v", results, err)
	}
}
