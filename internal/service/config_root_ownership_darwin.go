//go:build darwin

package service

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var installedDarwinPlistName = regexp.MustCompile(`^me\.mewis\.(cm|chatgpt-mcp)-(user|system)-[a-f0-9]{12}\.plist$`)

func checkInstalledConfigRootOwnership(spec Spec) error {
	if spec.Scope != ScopeUser && spec.Scope != ScopeSystem {
		return errors.New("installed service ownership check requires a valid service scope")
	}
	if !filepath.IsAbs(spec.Account.HomeDir) || filepath.Clean(spec.Account.HomeDir) != spec.Account.HomeDir || spec.Account.Username == "" {
		return errors.New("installed service ownership check requires an absolute account home and username")
	}
	home, err := os.Lstat(spec.Account.HomeDir)
	if err != nil {
		return fmt.Errorf("verify managed service account home: %w", err)
	}
	if !home.IsDir() || home.Mode()&os.ModeSymlink != 0 {
		return errors.New("managed service account home must be a real directory")
	}
	uid, err := strconv.Atoi(spec.Account.UID)
	if err != nil || uid < 0 {
		return errors.New("installed service ownership check requires a numeric account UID")
	}
	return checkInstalledDarwinConfigRootOwnership(spec,
		filepath.Join(spec.Account.HomeDir, "Library", "LaunchAgents"),
		filepath.Join(string(filepath.Separator), "Library", "LaunchDaemons"), inspectInstalledDarwinLaunchd)
}

func inspectInstalledDarwinLaunchd(ctx context.Context, target string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "launchctl", "print", target).CombinedOutput()
	if err != nil {
		if strings.Contains(string(output), "Could not find service") || strings.Contains(string(output), "Could not find specified service") {
			return "", errLaunchdNotLoaded
		}
		return "", fmt.Errorf("inspect launchd service %s: %w: %s", target, err, strings.TrimSpace(string(output)))
	}
	return string(output), nil
}

func checkInstalledDarwinConfigRootOwnership(spec Spec, userDir, systemDir string, inspect launchdInspect) error {
	if inspect == nil {
		return errors.New("launchd ownership verification is unavailable")
	}
	for _, directory := range []struct {
		path  string
		scope Scope
	}{{userDir, ScopeUser}, {systemDir, ScopeSystem}} {
		if err := scanInstalledDarwinConfigRootOwners(spec, directory.path, directory.scope, inspect); err != nil {
			return err
		}
	}
	return nil
}

func scanInstalledDarwinConfigRootOwners(spec Spec, directory string, scope Scope, inspect launchdInspect) error {
	if !filepath.IsAbs(directory) || filepath.Clean(directory) != directory {
		return fmt.Errorf("invalid launchd definition directory %q", directory)
	}
	var directoryInfo os.FileInfo
	for _, path := range []string{filepath.Dir(directory), directory} {
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("inspect launchd definition directory %s: %w", path, err)
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("launchd definition directory %s is not a real directory", path)
		}
		if path == directory {
			directoryInfo = info
		}
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return fmt.Errorf("open launchd definition directory %s: %w", directory, err)
	}
	defer root.Close()
	openedInfo, openedErr := root.Stat(".")
	currentInfo, currentErr := os.Lstat(directory)
	if openedErr != nil || currentErr != nil || !currentInfo.IsDir() || !os.SameFile(directoryInfo, openedInfo) || !os.SameFile(openedInfo, currentInfo) {
		return fmt.Errorf("launchd definition directory %s changed during verification: %v %v", directory, openedErr, currentErr)
	}
	directoryFile, err := root.Open(".")
	if err != nil {
		return fmt.Errorf("open launchd definition directory %s: %w", directory, err)
	}
	entries, readErr := directoryFile.ReadDir(-1)
	closeErr := directoryFile.Close()
	if readErr != nil || closeErr != nil {
		return fmt.Errorf("list launchd definitions in %s: %v %v", directory, readErr, closeErr)
	}
	for _, entry := range entries {
		if !installedDarwinPlistName.MatchString(entry.Name()) {
			continue
		}
		name := entry.Name()
		info, err := root.Lstat(name)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 64*1024 {
			return fmt.Errorf("unverifiable installed CodeMCP launchd definition %s", name)
		}
		file, err := root.Open(name)
		if err != nil {
			return err
		}
		opened, statErr := file.Stat()
		data, readErr := io.ReadAll(io.LimitReader(file, 64*1024+1))
		closeErr := file.Close()
		if statErr != nil || readErr != nil || closeErr != nil {
			return fmt.Errorf("read installed CodeMCP launchd definition %s: %v %v %v", name, statErr, readErr, closeErr)
		}
		fresh, err := root.Lstat(name)
		if err != nil || !opened.Mode().IsRegular() || !fresh.Mode().IsRegular() || !os.SameFile(info, opened) || !os.SameFile(opened, fresh) || len(data) > 64*1024 {
			return fmt.Errorf("installed CodeMCP launchd definition %s changed or is not a regular file: %v", name, err)
		}
		id := strings.TrimSuffix(strings.TrimPrefix(name, "me.mewis."), ".plist")
		label, args, ok := parseCleanupLaunchdPlist(data)
		username, hasUsername, usernameOK := installedDarwinPlistUserName(data)
		if !ok || !usernameOK || label != "me.mewis."+id || len(args) != 11 {
			return fmt.Errorf("invalid installed CodeMCP launchd definition %s", name)
		}
		ownerScope := ScopeUser
		if strings.Contains(id, "-system-") {
			ownerScope = ScopeSystem
		}
		if ownerScope != scope || (scope == ScopeSystem && (!hasUsername || username == "")) || (scope == ScopeUser && hasUsername) {
			return fmt.Errorf("invalid installed CodeMCP launchd scope or account in %s", name)
		}
		binary, configRoot := args[0], args[2]
		if !filepath.IsAbs(binary) || filepath.Clean(binary) != binary || !filepath.IsAbs(configRoot) || filepath.Clean(configRoot) != configRoot {
			return fmt.Errorf("invalid installed CodeMCP binary or config root in %s", name)
		}
		switch filepath.Base(binary) {
		case "cm", "codemcp", "chatgpt-mcp":
		default:
			return fmt.Errorf("unverifiable installed CodeMCP binary in %s", name)
		}
		wantID := ID(configRoot, scope)
		legacy := strings.HasPrefix(id, "chatgpt-mcp-")
		if legacy {
			wantID = strings.Replace(wantID, "cm-", "chatgpt-mcp-", 1)
		}
		if id != wantID {
			return fmt.Errorf("installed CodeMCP service %s has an inconsistent config root identity", id)
		}
		ownerSpec := Spec{ID: id, Scope: scope, ConfigRoot: configRoot, Binary: binary, EnvironmentHash: args[10], Account: Account{Username: username}}
		if string(data) != DarwinPlist(ownerSpec) {
			return fmt.Errorf("unverifiable installed CodeMCP launchd definition %s", name)
		}
		if scope == ScopeSystem && username != spec.Account.Username {
			continue
		}
		path := filepath.Join(directory, name)
		target := "system/me.mewis." + id
		if scope == ScopeUser {
			target = "gui/" + spec.Account.UID + "/me.mewis." + id
		}
		output, err := inspect(context.Background(), target)
		if err != nil && !errors.Is(err, errLaunchdNotLoaded) {
			return fmt.Errorf("cannot verify installed launchd service %s: %w", id, err)
		}
		if err == nil && !installedDarwinLaunchdPrintMatches(output, path, binary, args) {
			return fmt.Errorf("launchd service %s does not match its installed definition", id)
		}
		owner := installedConfigRootOwner{id: id, scope: scope, configRoot: configRoot}
		if legacy {
			if err := rejectLegacyDarwinConfigRootAlias(spec, owner); err != nil {
				return err
			}
			continue
		}
		if err := verifyInstalledConfigRootOwner(spec, owner); err != nil {
			return err
		}
	}
	return nil
}

func installedDarwinPlistUserName(data []byte) (string, bool, bool) {
	decoder := xml.NewDecoder(strings.NewReader(string(data)))
	var key, username string
	found := false
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return username, found, true
		}
		if err != nil {
			return "", false, false
		}
		if start, ok := token.(xml.StartElement); ok {
			switch start.Name.Local {
			case "key":
				if err := decoder.DecodeElement(&key, &start); err != nil {
					return "", false, false
				}
			case "string":
				if key == "UserName" {
					if found || decoder.DecodeElement(&username, &start) != nil {
						return "", false, false
					}
					found = true
				}
			}
		}
	}
}

func installedDarwinLaunchdPrintMatches(output, path, binary string, expectedArgs []string) bool {
	lines := strings.Split(output, "\n")
	if len(lines) < 5 || !strings.HasSuffix(lines[0], " = {") || strings.TrimSuffix(lines[0], " = {") == "" {
		return false
	}
	var indent string
	var pathSeen, programSeen, argsSeen, inArgs, closed bool
	argIndex := 0
	for _, line := range lines[1:] {
		if closed {
			if line != "" {
				return false
			}
			continue
		}
		if line == "}" {
			if inArgs {
				return false
			}
			closed = true
			continue
		}
		if line == "" && !inArgs {
			continue
		}
		depth := line[:len(line)-len(strings.TrimLeft(line, " \t"))]
		if indent == "" {
			if depth == "" {
				return false
			}
			indent = depth
		}
		if inArgs {
			if line == indent+"}" {
				inArgs = false
				continue
			}
			if !strings.HasPrefix(line, indent+indent) || argIndex >= len(expectedArgs) ||
				strings.TrimPrefix(line, indent+indent) != expectedArgs[argIndex] {
				return false
			}
			argIndex++
			continue
		}
		if depth != indent {
			continue
		}
		key, value, ok := strings.Cut(strings.TrimPrefix(line, indent), " = ")
		if !ok {
			continue
		}
		switch key {
		case "path":
			if pathSeen || value != path {
				return false
			}
			pathSeen = true
		case "program":
			if programSeen || value != binary {
				return false
			}
			programSeen = true
		case "arguments":
			if argsSeen || value != "{" {
				return false
			}
			argsSeen, inArgs = true, true
		}
	}
	return closed && pathSeen && programSeen && argsSeen && !inArgs && argIndex == len(expectedArgs)
}

func rejectLegacyDarwinConfigRootAlias(spec Spec, owner installedConfigRootOwner) error {
	requested, err := os.Stat(spec.ConfigRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	installed, err := os.Stat(owner.configRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !requested.IsDir() || !installed.IsDir() {
		return errors.New("managed config root is not a directory")
	}
	if os.SameFile(requested, installed) {
		return fmt.Errorf("config root is already owned by installed managed service %s (%s) using %s", owner.id, owner.scope, owner.configRoot)
	}
	return nil
}
