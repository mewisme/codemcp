//go:build windows

package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

const windowsInstalledLauncherMaxBytes = 64 * 1024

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
		if strings.HasPrefix(id, "chatgpt-mcp-user-") && owner.id == spec.ID &&
			filepath.Clean(owner.configRoot) == filepath.Clean(spec.ConfigRoot) {
			return fmt.Errorf("config root is already owned by historical installed Windows service %s; remove the old service before installing %s", id, spec.ID)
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
	description := installedWindowsTaskText(task, "RegistrationInfo", "Description")
	legacy := strings.HasPrefix(id, "chatgpt-mcp-user-")
	if description != "CodeMCP managed runtime" && !(legacy && description == "ChatGPT MCP managed runtime") ||
		installedWindowsTaskText(task, "Triggers", "LogonTrigger", "UserId") == "" {
		return installedConfigRootOwner{}, true, invalid
	}
	commandLine := installedWindowsTaskText(task, "Actions", "Exec", "Arguments")
	args, ok := parseWindowsCleanupArgs(commandLine)
	if !ok || len(args) != 3 || args[0] != "//B" || args[1] != "//NoLogo" ||
		windowsCommandLine(args) != commandLine {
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
	canonicalID := ID(root, ScopeUser)
	if legacy {
		if strings.Replace(canonicalID, "cm-user-", "chatgpt-mcp-user-", 1) != id {
			return installedConfigRootOwner{}, true, fmt.Errorf("%w: historical service ID does not match launcher config root", invalid)
		}
	} else if canonicalID != id {
		return installedConfigRootOwner{}, true, fmt.Errorf("%w: service ID does not match launcher config root", invalid)
	}
	installed := Spec{ID: id, Scope: ScopeUser, ConfigRoot: root, Account: spec.Account}
	expected, err := WindowsTaskXML(installed)
	if err != nil {
		return installedConfigRootOwner{}, true, err
	}
	if description == "ChatGPT MCP managed runtime" {
		expected = strings.Replace(expected, "CodeMCP managed runtime", description, 1)
	}
	if installedWindowsTaskText(task, "Settings", "Enabled") == "false" {
		expected = strings.Replace(expected, "<Hidden>true</Hidden>\n    <Enabled>true</Enabled>", "<Hidden>true</Hidden>\n    <Enabled>false</Enabled>", 1)
	}
	if !windowsTaskDefinitionMatches(raw, expected, spec.Account.UID) {
		return installedConfigRootOwner{}, true, invalid
	}
	if err := verifyInstalledWindowsLauncher(installed); err != nil {
		return installedConfigRootOwner{}, true, fmt.Errorf("%w: %v", invalid, err)
	}
	return installedConfigRootOwner{id: canonicalID, scope: ScopeUser, configRoot: root}, true, nil
}

func verifyInstalledWindowsLauncher(spec Spec) error {
	root, err := os.OpenRoot(spec.ConfigRoot)
	if err != nil {
		return fmt.Errorf("open launcher root: %w", err)
	}
	defer root.Close()
	rootBefore, err := os.Stat(spec.ConfigRoot)
	if err != nil {
		return fmt.Errorf("stat launcher root: %w", err)
	}
	openedRoot, err := root.Stat(".")
	if err != nil {
		return fmt.Errorf("stat open launcher root: %w", err)
	}
	if !rootBefore.IsDir() || !os.SameFile(rootBefore, openedRoot) {
		return errors.New("launcher root changed while opening")
	}
	name := filepath.Base(windowsLauncherPath(spec))
	before, err := root.Lstat(name)
	if err != nil {
		return fmt.Errorf("stat launcher: %w", err)
	}
	if !before.Mode().IsRegular() {
		return errors.New("launcher is not a regular file")
	}
	if before.Size() > windowsInstalledLauncherMaxBytes {
		return errors.New("launcher exceeds 64 KiB limit")
	}
	file, err := root.Open(name)
	if err != nil {
		return fmt.Errorf("open launcher: %w", err)
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return fmt.Errorf("stat open launcher: %w", err)
	}
	if !opened.Mode().IsRegular() || !os.SameFile(before, opened) {
		return errors.New("launcher changed while opening")
	}
	data, err := io.ReadAll(io.LimitReader(file, windowsInstalledLauncherMaxBytes+1))
	if err != nil {
		return fmt.Errorf("read launcher: %w", err)
	}
	openedAfter, err := file.Stat()
	if err != nil {
		return fmt.Errorf("restat open launcher: %w", err)
	}
	after, err := root.Lstat(name)
	if err != nil {
		return fmt.Errorf("restat launcher: %w", err)
	}
	rootAfter, err := os.Stat(spec.ConfigRoot)
	if err != nil {
		return fmt.Errorf("restat launcher root: %w", err)
	}
	if !rootAfter.IsDir() || !os.SameFile(rootBefore, rootAfter) {
		return errors.New("launcher root changed while reading")
	}
	if !after.Mode().IsRegular() || !os.SameFile(before, openedAfter) || !os.SameFile(before, after) ||
		before.Size() != openedAfter.Size() || before.Size() != after.Size() ||
		!before.ModTime().Equal(openedAfter.ModTime()) || !before.ModTime().Equal(after.ModTime()) {
		return errors.New("launcher changed while reading")
	}
	if len(data) > windowsInstalledLauncherMaxBytes {
		return errors.New("launcher exceeds 64 KiB limit")
	}
	if int64(len(data)) != before.Size() {
		return errors.New("launcher changed while reading")
	}
	command, err := installedWindowsLauncherCommand(data)
	if err != nil {
		return err
	}
	args, ok := parseWindowsCleanupArgs(command)
	if !ok || len(args) != 11 || args[1] != "--config-dir" || args[2] != spec.ConfigRoot ||
		args[3] != "_service" || args[4] != "run" || args[5] != "--service-id" || args[6] != spec.ID ||
		args[7] != "--service-scope" || args[8] != "user" || args[9] != "--service-environment-hash" ||
		!filepath.IsAbs(args[0]) || filepath.Clean(args[0]) != args[0] ||
		!strings.EqualFold(filepath.Ext(args[0]), ".exe") || windowsCommandLine(args) != command {
		return errors.New("launcher command is not canonical for installed service")
	}
	spec.Binary, spec.EnvironmentHash = args[0], args[10]
	if !bytes.Equal(data, windowsLauncherBytes(spec)) {
		return errors.New("launcher script differs from canonical managed service")
	}
	return nil
}

func installedWindowsLauncherCommand(data []byte) (string, error) {
	if len(data) < 4 || len(data)%2 != 0 || data[0] != 0xff || data[1] != 0xfe {
		return "", errors.New("launcher has invalid UTF-16LE BOM or byte length")
	}
	units := make([]uint16, (len(data)-2)/2)
	for i := 0; i < len(units); i++ {
		units[i] = uint16(data[i*2+2]) | uint16(data[i*2+3])<<8
		if units[i] == 0 || units[i] >= 0xdc00 && units[i] <= 0xdfff {
			return "", errors.New("launcher has malformed UTF-16")
		}
		if units[i] >= 0xd800 && units[i] <= 0xdbff {
			if i+1 >= len(units) {
				return "", errors.New("launcher has malformed UTF-16")
			}
			next := uint16(data[(i+1)*2+2]) | uint16(data[(i+1)*2+3])<<8
			if next < 0xdc00 || next > 0xdfff {
				return "", errors.New("launcher has malformed UTF-16")
			}
			i++
			units[i] = next
		}
	}
	script := string(utf16.Decode(units))
	const prefix = `exitCode = shell.Run("`
	const suffix = `", 0, True)`
	start := strings.Index(script, prefix)
	if start < 0 {
		return "", errors.New("launcher is missing canonical run command")
	}
	rest := script[start+len(prefix):]
	end := strings.Index(rest, suffix)
	if end < 0 {
		return "", errors.New("launcher has malformed run command")
	}
	return strings.ReplaceAll(rest[:end], `""`, `"`), nil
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
