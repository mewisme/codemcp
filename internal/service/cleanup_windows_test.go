//go:build windows

package service

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type cleanupWindowsFake struct {
	ids     []string
	xml     string
	state   string
	deletes int
	states  int
}

func (f *cleanupWindowsFake) List(context.Context) ([]string, error)      { return f.ids, nil }
func (f *cleanupWindowsFake) XML(context.Context, string) (string, error) { return f.xml, nil }
func (f *cleanupWindowsFake) State(context.Context, string) (string, error) {
	f.states++
	return f.state, nil
}
func (f *cleanupWindowsFake) Delete(context.Context, string) error { f.deletes++; return nil }

func TestWindowsCleanupRequiresExplicitSelection(t *testing.T) {
	f := &cleanupWindowsFake{}
	_, err := cleanupBrokenWindowsDefinitions(context.Background(), ServiceCleanupOptions{HomeDir: `C:\Users\test`, Apply: true}, f)
	if err == nil || f.deletes != 0 {
		t.Fatalf("bulk apply accepted: %v", err)
	}
}

func TestWindowsCleanupRejectsUnownedAndRunningTasks(t *testing.T) {
	id := "cm-user-0123456789ab"
	f := &cleanupWindowsFake{ids: []string{id}, xml: `<Task><RegistrationInfo><Description>Other application</Description></RegistrationInfo></Task>`, state: "Running"}
	items, err := cleanupBrokenWindowsDefinitions(context.Background(), ServiceCleanupOptions{HomeDir: `C:\Users\test`, ServiceID: id, Apply: true}, f)
	if err == nil || len(items) != 0 || f.deletes != 0 {
		t.Fatalf("unowned task removed: %v %v", items, err)
	}
}

func TestWindowsCleanupArgumentParsing(t *testing.T) {
	args := []string{`C:\Program Files\cm.exe`, "--config-dir", `C:\Users\test\.cm`, "_service", "run", "--service-id", "cm-user-0123456789ab", "--service-scope", "user", "--service-environment-hash", ""}
	line := windowsCommandLine(args)
	parsed, ok := parseWindowsCleanupArgs(line)
	if !ok || len(parsed) != len(args) {
		t.Fatalf("failed to parse %q: %v", line, parsed)
	}
	for i := range args {
		if args[i] != parsed[i] {
			t.Fatalf("argument %d: %q != %q", i, parsed[i], args[i])
		}
	}
}

func windowsCleanupFixture(t *testing.T) (Spec, ServiceCleanupOptions, *cleanupWindowsFake) {
	t.Helper()
	home := t.TempDir()
	root := filepath.Join(home, "previous-config")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	spec := Spec{
		ID: ID(root, ScopeUser), Scope: ScopeUser, ConfigRoot: root,
		Binary: filepath.Join(root, "removed", "cm.exe"), EnvironmentHash: "previous",
		Account: Account{HomeDir: home, Username: `PC\Mew`},
	}
	if err := os.WriteFile(windowsLauncherPath(spec), windowsLauncherBytes(spec), 0600); err != nil {
		t.Fatal(err)
	}
	xml, err := WindowsTaskXML(spec)
	if err != nil {
		t.Fatal(err)
	}
	return spec, ServiceCleanupOptions{HomeDir: home, ServiceID: spec.ID}, &cleanupWindowsFake{ids: []string{spec.ID}, xml: xml, state: "Ready"}
}

func TestWindowsCleanupVerifiedDryRunAndApply(t *testing.T) {
	spec, options, fake := windowsCleanupFixture(t)
	items, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake)
	if err != nil || len(items) != 1 || items[0].Removed || fake.deletes != 0 {
		t.Fatalf("dry run: items=%+v err=%v deletes=%d", items, err, fake.deletes)
	}
	if !strings.Contains(items[0].Reason, "executable") || items[0].ID != spec.ID {
		t.Fatalf("unexpected discovery: %+v", items)
	}
	options.Apply = true
	items, err = cleanupBrokenWindowsDefinitions(t.Context(), options, fake)
	if err != nil || len(items) != 1 || !items[0].Removed || fake.deletes != 1 || fake.states < 3 {
		t.Fatalf("apply: items=%+v err=%v deletes=%d states=%d", items, err, fake.deletes, fake.states)
	}
	if _, err := os.Stat(windowsLauncherPath(spec)); err != nil {
		t.Fatalf("configuration unexpectedly removed: %v", err)
	}
}

func TestWindowsCleanupProtectsActiveAndCurrentServices(t *testing.T) {
	spec, options, fake := windowsCleanupFixture(t)
	options.Apply = true
	fake.state = "Running"
	if _, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake); err == nil || fake.deletes != 0 {
		t.Fatalf("running task deleted: %v", err)
	}
	fake.state = "Ready"
	options.CurrentServiceID = spec.ID
	if _, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake); err == nil || fake.deletes != 0 {
		t.Fatalf("current task deleted: %v", err)
	}
}

func TestWindowsCleanupMissingLauncherRequiresTaskOwnershipAndInactiveState(t *testing.T) {
	spec, options, fake := windowsCleanupFixture(t)
	if err := os.Remove(windowsLauncherPath(spec)); err != nil {
		t.Fatal(err)
	}
	items, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake)
	if err != nil || len(items) != 1 || items[0].Binary != windowsLauncherPath(spec) || !strings.Contains(items[0].Reason, "launcher") {
		t.Fatalf("missing launcher not detected: items=%+v err=%v", items, err)
	}
	options.Apply = true
	fake.state = "Running"
	if _, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake); err == nil || fake.deletes != 0 {
		t.Fatalf("running launcherless task removed: %v", err)
	}
	fake.state = "Ready"
	fake.xml = strings.Replace(fake.xml, "<RunLevel>LeastPrivilege</RunLevel>", "<RunLevel>HighestAvailable</RunLevel>", 1)
	if _, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake); err == nil || fake.deletes != 0 {
		t.Fatalf("unowned launcherless task removed: %v", err)
	}
	fake.xml, err = WindowsTaskXML(spec)
	if err != nil {
		t.Fatal(err)
	}
	items, err = cleanupBrokenWindowsDefinitions(t.Context(), options, fake)
	if err != nil || len(items) != 1 || !items[0].Removed || fake.deletes != 1 {
		t.Fatalf("missing launcher cleanup failed: items=%+v err=%v", items, err)
	}
}

func TestWindowsCleanupRejectsSymlinkLauncher(t *testing.T) {
	spec, options, fake := windowsCleanupFixture(t)
	path := windowsLauncherPath(spec)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(options.HomeDir, "external.vbs"), path); err != nil {
		t.Skipf("Windows symlink creation unavailable: %v", err)
	}
	options.Apply = true
	if _, err := cleanupBrokenWindowsDefinitions(t.Context(), options, fake); err == nil || fake.deletes != 0 {
		t.Fatalf("symlinked launcher unexpectedly removable: %v", err)
	}
}
