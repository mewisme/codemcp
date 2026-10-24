//go:build windows

package service

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type windowsOwnershipFixtureReader struct {
	ids       []string
	xml       map[string]string
	listErr   error
	xmlErr    error
	readCount int
}

func (f *windowsOwnershipFixtureReader) List(context.Context) ([]string, error) {
	return f.ids, f.listErr
}

func (f *windowsOwnershipFixtureReader) XML(_ context.Context, id string) (string, error) {
	f.readCount++
	return f.xml[id], f.xmlErr
}

func windowsOwnershipFixture(t *testing.T) (Spec, Spec, *windowsOwnershipFixtureReader) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	home := t.TempDir()
	requestedRoot := filepath.Join(home, "requested")
	installedRoot := filepath.Join(home, "installed")
	for _, dir := range []string{requestedRoot, installedRoot} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	account := Account{Username: `TEST\Owner`, UID: windowsTaskFixtureSID, HomeDir: home}
	requested := Spec{ID: ID(requestedRoot, ScopeUser), Scope: ScopeUser, ConfigRoot: requestedRoot, Account: account}
	installed := Spec{ID: ID(installedRoot, ScopeUser), Scope: ScopeUser, ConfigRoot: installedRoot, Account: account}
	xml, err := WindowsTaskXML(installed)
	if err != nil {
		t.Fatal(err)
	}
	return requested, installed, &windowsOwnershipFixtureReader{ids: []string{installed.ID}, xml: map[string]string{installed.ID: xml}}
}

func TestWindowsInstalledOwnershipAcceptsDistinctAndExistingRoot(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil {
		t.Fatalf("distinct root rejected: %v", err)
	}
	if fixture.readCount != 1 {
		t.Fatalf("expected one XML read, got %d", fixture.readCount)
	}
	requested = installed
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil {
		t.Fatalf("existing service replacement rejected: %v", err)
	}
	fixture.ids = []string{"some-other-task"}
	fixture.readCount = 0
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil || fixture.readCount != 0 {
		t.Fatalf("unrelated task inspected: err=%v reads=%d", err, fixture.readCount)
	}
}

func TestWindowsInstalledOwnershipRejectsStoppedRootAlias(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	alias := filepath.Join(filepath.Dir(requested.ConfigRoot), "linked-root")
	if err := os.Symlink(installed.ConfigRoot, alias); err != nil {
		alias = strings.ToUpper(installed.ConfigRoot)
		if alias == installed.ConfigRoot {
			alias = strings.ToLower(installed.ConfigRoot)
		}
		if _, statErr := os.Stat(alias); statErr != nil {
			t.Skipf("directory aliases unavailable: symlink=%v casing=%v", err, statErr)
		}
	}
	requested.ConfigRoot = alias
	requested.ID = ID(alias, ScopeUser)
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil || !strings.Contains(err.Error(), "already owned") {
		t.Fatalf("stopped installed service root alias accepted: %v", err)
	}
}

func TestWindowsInstalledOwnershipRejectsOverwrittenID(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	installed.ID = requested.ID
	xml, err := WindowsTaskXML(installed)
	if err != nil {
		t.Fatal(err)
	}
	fixture.ids = []string{requested.ID}
	fixture.xml = map[string]string{requested.ID: xml}
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil || !strings.Contains(err.Error(), "inconsistent") {
		t.Fatalf("existing ID with different installed root accepted: %v", err)
	}
}

func TestWindowsInstalledOwnershipRequiresCurrentAccount(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	other := installed
	other.Account.Username = `OTHER\User`
	other.Account.UID = "S-1-5-21-99-99-99-1002"
	xml, err := WindowsTaskXML(other)
	if err != nil {
		t.Fatal(err)
	}
	fixture.xml[installed.ID] = xml
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil {
		t.Fatalf("other account task must be ignored: %v", err)
	}
	fixture.ids = []string{requested.ID}
	fixture.xml = map[string]string{requested.ID: strings.ReplaceAll(xml, installed.ID, requested.ID)}
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil || !strings.Contains(err.Error(), "different account") {
		t.Fatalf("other account task with target ID may be overwritten: %v", err)
	}
}

func TestWindowsInstalledOwnershipAcceptsSchedulerSID(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	xml := fixture.xml[installed.ID]
	fixture.xml[installed.ID] = strings.ReplaceAll(xml, "<UserId>"+requested.Account.Username+"</UserId>", "<UserId>"+requested.Account.UID+"</UserId>")
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil {
		t.Fatalf("scheduler-resolved SID rejected: %v", err)
	}
}

func TestWindowsInstalledOwnershipIncludesDisabledTask(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	fixture.xml[installed.ID] = strings.Replace(fixture.xml[installed.ID],
		"<Hidden>true</Hidden>\n    <Enabled>true</Enabled>", "<Hidden>true</Hidden>\n    <Enabled>false</Enabled>", 1)
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err != nil {
		t.Fatalf("disabled installed task not recognized: %v", err)
	}
}

func TestWindowsInstalledOwnershipRejectsUnverifiedDefinitions(t *testing.T) {
	requested, installed, fixture := windowsOwnershipFixture(t)
	valid := fixture.xml[installed.ID]
	cases := map[string]string{
		"description":  strings.Replace(valid, "CodeMCP managed runtime", "Unrelated task", 1),
		"elevation":    strings.Replace(valid, "<RunLevel>LeastPrivilege</RunLevel>", "<RunLevel>HighestAvailable</RunLevel>", 1),
		"executor":     strings.Replace(valid, "wscript.exe", "cmd.exe", 1),
		"launcher":     strings.Replace(valid, ".service-launcher-", "another-launcher-", 1),
		"extra action": strings.Replace(valid, "</Actions>", "<Exec><Command>cmd.exe</Command></Exec></Actions>", 1),
		"malformed":    "<Task>",
	}
	for name, xml := range cases {
		t.Run(name, func(t *testing.T) {
			fixture.xml[installed.ID] = xml
			if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil {
				t.Fatal("unverified installed task accepted")
			}
		})
	}
}

func TestWindowsInstalledOwnershipFailsClosedOnProbeErrors(t *testing.T) {
	requested, _, fixture := windowsOwnershipFixture(t)
	fixture.listErr = errors.New("scheduler unavailable")
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil || !strings.Contains(err.Error(), "scheduler unavailable") {
		t.Fatalf("list error ignored: %v", err)
	}
	fixture.listErr = nil
	fixture.xmlErr = errors.New("access denied")
	if err := checkInstalledWindowsConfigRootOwnership(requested, fixture); err == nil || !strings.Contains(err.Error(), "access denied") {
		t.Fatalf("XML access error ignored: %v", err)
	}
}

func TestWindowsInstalledOwnershipValidatesAuthorizedUser(t *testing.T) {
	requested, _, _ := windowsOwnershipFixture(t)
	requested.Scope = ScopeSystem
	if err := checkInstalledConfigRootOwnership(requested); err == nil {
		t.Fatal("Windows system service unexpectedly accepted")
	}
	requested.Scope = ScopeUser
	requested.Account.Username = ""
	if err := checkInstalledConfigRootOwnership(requested); err == nil {
		t.Fatal("missing account unexpectedly accepted")
	}
	requested.Account.Username = `TEST\Owner`
	requested.Account.UID = ""
	if err := checkInstalledConfigRootOwnership(requested); err == nil {
		t.Fatal("missing account SID unexpectedly accepted")
	}
}
