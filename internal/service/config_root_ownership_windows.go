//go:build windows

package service

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

type windowsInstalledTaskReader interface {
	List(context.Context) ([]string, error)
	XML(context.Context, string) (string, error)
}

func checkInstalledConfigRootOwnership(spec Spec) error {
	if spec.Scope != ScopeUser || spec.Account.Username == "" || !windowsTaskSIDPattern.MatchString(spec.Account.UID) ||
		spec.Account.HomeDir == "" || !filepath.IsAbs(spec.Account.HomeDir) {
		return errors.New("Windows managed service ownership requires an authorized user account, SID and absolute home directory")
	}
	return checkInstalledWindowsConfigRootOwnership(spec, windowsCleanupCommands{})
}

func checkInstalledWindowsConfigRootOwnership(spec Spec, tasks windowsInstalledTaskReader) error {
	ctx := context.Background()
	ids, err := tasks.List(ctx)
	if err != nil {
		return fmt.Errorf("list installed Windows managed services: %w", err)
	}
	for _, id := range ids {
		if !windowsManagedID.MatchString(id) {
			continue
		}
		raw, err := tasks.XML(ctx, id)
		if err != nil {
			return fmt.Errorf("inspect installed Windows service %s: %w", id, err)
		}
		owner, accountOwned, err := parseInstalledWindowsConfigRootOwner(spec, id, raw)
		if err != nil {
			return fmt.Errorf("inspect installed Windows service %s: %w", id, err)
		}
		if !accountOwned {
			if id == spec.ID {
				return fmt.Errorf("installed Windows service %s belongs to a different account; refusing replacement", id)
			}
			continue
		}
		if err := verifyInstalledConfigRootOwner(spec, owner); err != nil {
			return fmt.Errorf("inspect installed Windows service %s: %w", id, err)
		}
	}
	return nil
}

func parseInstalledWindowsConfigRootOwner(spec Spec, id, raw string) (installedConfigRootOwner, bool, error) {
	invalid := errors.New("installed CodeMCP task definition is unverified")
	task, ok := parseWindowsTaskDefinition(raw)
	if !ok {
		return installedConfigRootOwner{}, false, invalid
	}
	principal := installedWindowsTaskText(task, "Principals", "Principal", "UserId")
	if principal == "" {
		return installedConfigRootOwner{}, false, invalid
	}
	if !strings.EqualFold(principal, spec.Account.Username) &&
		(spec.Account.UID == "" || !windowsTaskSIDPattern.MatchString(spec.Account.UID) || !strings.EqualFold(principal, spec.Account.UID)) {
		return installedConfigRootOwner{}, false, nil
	}
	if installedWindowsTaskText(task, "RegistrationInfo", "Description") != "CodeMCP managed runtime" ||
		installedWindowsTaskText(task, "Triggers", "LogonTrigger", "UserId") == "" {
		return installedConfigRootOwner{}, true, invalid
	}
	commandLine := installedWindowsTaskText(task, "Actions", "Exec", "Arguments")
	args, ok := parseWindowsCleanupArgs(commandLine)
	if !ok || len(args) != 3 || args[0] != "//B" || args[1] != "//NoLogo" {
		return installedConfigRootOwner{}, true, invalid
	}
	launcher := args[2]
	if !filepath.IsAbs(launcher) || filepath.Clean(launcher) != launcher {
		return installedConfigRootOwner{}, true, invalid
	}
	root := filepath.Dir(launcher)
	if launcher != filepath.Join(root, ".service-launcher-"+id+".vbs") {
		return installedConfigRootOwner{}, true, invalid
	}
	installed := Spec{ID: id, Scope: ScopeUser, ConfigRoot: root, Account: spec.Account}
	expected, err := WindowsTaskXML(installed)
	if err != nil {
		return installedConfigRootOwner{}, true, err
	}
	if installedWindowsTaskText(task, "Settings", "Enabled") == "false" {
		expected = strings.Replace(expected, "<Hidden>true</Hidden>\n    <Enabled>true</Enabled>", "<Hidden>true</Hidden>\n    <Enabled>false</Enabled>", 1)
	}
	if !windowsTaskDefinitionMatches(raw, expected, spec.Account.UID) {
		return installedConfigRootOwner{}, true, invalid
	}
	return installedConfigRootOwner{id: id, scope: ScopeUser, configRoot: root}, true, nil
}

func installedWindowsTaskText(node *windowsTaskNode, path ...string) string {
	for _, name := range path {
		var next *windowsTaskNode
		for _, child := range node.children {
			if child.name.Local == name {
				next = child
				break
			}
		}
		if next == nil {
			return ""
		}
		node = next
	}
	return node.text
}
