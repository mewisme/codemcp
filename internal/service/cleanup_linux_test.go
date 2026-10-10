//go:build linux

package service

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func brokenServiceFixture(t *testing.T, legacy bool) (ServiceCleanupOptions, string) {
	t.Helper()
	home := t.TempDir()
	root := filepath.Join(home, ".config", "cm")
	id := ID(root, ScopeUser)
	if legacy {
		id = strings.Replace(id, "cm-user-", "chatgpt-mcp-user-", 1)
	}
	name := "codemcp"
	if legacy {
		name = "chatgpt-mcp"
	}
	spec := Spec{
		ID: id, Scope: ScopeUser, ConfigRoot: root,
		Binary:          filepath.Join(root, "runtime", "bin", "go-run", "obsolete", name),
		EnvironmentHash: "previous", Account: Account{HomeDir: home},
	}
	unit := LinuxUnit(spec)
	if legacy {
		unit = strings.Replace(unit, "Description=CodeMCP managed runtime", "Description=ChatGPT MCP managed runtime", 1)
	}
	path := filepath.Join(home, ".config", "systemd", "user", id+".service")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(unit), 0600); err != nil {
		t.Fatal(err)
	}
	return ServiceCleanupOptions{HomeDir: home, CurrentServiceID: ID(filepath.Join(home, ".cm"), ScopeUser)}, path
}

func fakeSystemdState(state string) systemdInspect {
	return func(context.Context, string) (string, error) {
		return state, nil
	}
}

func TestBrokenSystemdServicesDryRunAndHistoricalOwnership(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(map[bool]string{false: "current-format", true: "historical-format"}[legacy], func(t *testing.T) {
			options, path := brokenServiceFixture(t, legacy)
			calls := 0
			result, err := cleanupBrokenLinuxDefinitions(t.Context(), options, fakeSystemdState("ActiveState=activating\nMainPID=0\nExecMainStatus=203\n"), func(context.Context, ...string) error { calls++; return nil })
			if err != nil || len(result) != 1 || result[0].Removed || !strings.Contains(result[0].Reason, "executable") {
				t.Fatalf("dry run result=%+v err=%v", result, err)
			}
			if calls != 0 {
				t.Fatalf("dry run invoked %d mutations", calls)
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("dry run removed definition: %v", err)
			}
		})
	}
}

func TestBrokenSystemdServicesNeverDeleteActiveOrCurrentOrUnverified(t *testing.T) {
	options, path := brokenServiceFixture(t, true)
	brokenID := strings.TrimSuffix(filepath.Base(path), ".service")
	baseline, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		status  string
		current string
		mutate  func(t *testing.T)
	}{
		{"active", "ActiveState=active\nMainPID=1234\nExecMainStatus=0\n", "", nil},
		{"still-running", "ActiveState=failed\nMainPID=1234\nExecMainStatus=203\n", "", nil},
		{"current-runtime", "ActiveState=failed\nMainPID=0\nExecMainStatus=203\n", brokenID, nil},
		{"spoofed-service-id", "ActiveState=failed\nMainPID=0\nExecMainStatus=203\n", "", func(t *testing.T) {
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(strings.Replace(string(data), "--service-id\" \""+brokenID, "--service-id\" \"another-service", 1)), 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"unknown-unit-format", "ActiveState=failed\nMainPID=0\nExecMainStatus=203\n", "", func(t *testing.T) {
			if err := os.WriteFile(path, []byte("[Service]\nExecStart=/bin/false\n"), 0600); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, baseline, 0600); err != nil {
				t.Fatal(err)
			}
			if tc.mutate != nil {
				tc.mutate(t)
			}
			test := options
			test.CurrentServiceID = tc.current
			test.ServiceID = brokenID
			test.Apply = true
			_, err := cleanupBrokenLinuxDefinitions(t.Context(), test, fakeSystemdState(tc.status), func(context.Context, ...string) error { t.Fatal("must not mutate unsafe service"); return nil })
			if err == nil {
				t.Fatal("unsafe cleanup should be rejected")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("definition was lost: %v", err)
			}
		})
	}
}

func TestBrokenSystemdServicesRequiresSpecificIDAndRechecks(t *testing.T) {
	options, path := brokenServiceFixture(t, true)
	options.Apply = true
	if _, err := cleanupBrokenLinuxDefinitions(t.Context(), options, nil, nil); err == nil || !strings.Contains(err.Error(), "--service-id") {
		t.Fatalf("bulk cleanup allowed: %v", err)
	}
	options.ServiceID = strings.TrimSuffix(filepath.Base(path), ".service")
	checks := 0
	_, err := cleanupBrokenLinuxDefinitions(t.Context(), options, func(context.Context, string) (string, error) {
		checks++
		if checks == 1 {
			return "ActiveState=failed\nMainPID=0\nExecMainStatus=203\n", nil
		}
		return "ActiveState=active\nMainPID=456\nExecMainStatus=0\n", nil
	}, func(context.Context, ...string) error { t.Fatal("must not mutate after state changed"); return nil })
	if err == nil || !strings.Contains(err.Error(), "changed during cleanup") {
		t.Fatalf("recheck err=%v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("definition disappeared: %v", err)
	}
}

func TestBrokenSystemdServicesApplyRemovesOnlyVerifiedUnit(t *testing.T) {
	options, path := brokenServiceFixture(t, true)
	options.Apply = true
	options.ServiceID = strings.TrimSuffix(filepath.Base(path), ".service")
	var calls [][]string
	results, err := cleanupBrokenLinuxDefinitions(t.Context(), options, fakeSystemdState("ActiveState=failed\nMainPID=0\nExecMainStatus=203\n"), func(_ context.Context, args ...string) error {
		calls = append(calls, append([]string(nil), args...))
		return nil
	})
	if err != nil || len(results) != 1 || !results[0].Removed {
		t.Fatalf("result=%+v err=%v", results, err)
	}
	want := [][]string{{"disable", "--now", options.ServiceID + ".service"}, {"reset-failed", options.ServiceID + ".service"}, {"daemon-reload"}}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("commands=%v want=%v", calls, want)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unit still exists: %v", err)
	}
}

func TestBrokenSystemdServicesFailClosedOnInspectionErrorOrSymlink(t *testing.T) {
	options, path := brokenServiceFixture(t, true)
	options.Apply = true
	options.ServiceID = strings.TrimSuffix(filepath.Base(path), ".service")
	_, err := cleanupBrokenLinuxDefinitions(t.Context(), options, func(context.Context, string) (string, error) { return "", errors.New("systemd unavailable") }, func(context.Context, ...string) error { t.Fatal("unexpected mutation"); return nil })
	if err == nil || !strings.Contains(err.Error(), "systemd unavailable") {
		t.Fatalf("systemctl failure silently ignored: %v", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	elsewhere := filepath.Join(t.TempDir(), "external.service")
	if err := os.WriteFile(elsewhere, []byte("safe"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, path); err != nil {
		t.Fatal(err)
	}
	_, err = cleanupBrokenLinuxDefinitions(t.Context(), options, fakeSystemdState("ActiveState=failed\nMainPID=0\nExecMainStatus=203\n"), func(context.Context, ...string) error { t.Fatal("unexpected mutation"); return nil })
	if err == nil {
		t.Fatal("symlink target must not be removable")
	}
	if data, err := os.ReadFile(elsewhere); err != nil || string(data) != "safe" {
		t.Fatalf("external file modified: %q %v", data, err)
	}
}

func TestBrokenSystemdServicesPreserveDefinitionOnBackendOrConcurrentChange(t *testing.T) {
	options, path := brokenServiceFixture(t, true)
	options.Apply = true
	options.ServiceID = strings.TrimSuffix(filepath.Base(path), ".service")
	failedStatus := fakeSystemdState("ActiveState=failed\nMainPID=0\nExecMainStatus=203\n")
	_, err := cleanupBrokenLinuxDefinitions(t.Context(), options, failedStatus, func(context.Context, ...string) error {
		return errors.New("cannot disable service")
	})
	if err == nil || !strings.Contains(err.Error(), "cannot disable service") {
		t.Fatalf("expected systemctl failure, got %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("failed backend operation removed unit: %v", err)
	}
	_, err = cleanupBrokenLinuxDefinitions(t.Context(), options, failedStatus, func(_ context.Context, args ...string) error {
		if args[0] == "disable" {
			return os.WriteFile(path, []byte("a concurrently replaced definition\n"), 0600)
		}
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "changed before removal") {
		t.Fatalf("concurrent replacement not detected: %v", err)
	}
	if content, err := os.ReadFile(path); err != nil || string(content) != "a concurrently replaced definition\n" {
		t.Fatalf("replacement was lost: %q, %v", content, err)
	}
}
