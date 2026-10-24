//go:build linux

package service

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var installedLinuxUnitName = regexp.MustCompile(`^(cm|chatgpt-mcp)-(user|system)-[a-f0-9]{12}\.service$`)
var installedLinuxExec = regexp.MustCompile(`(?m)^ExecStart="([^"\n]+)" "--config-dir" "([^"\n]+)" "_service" "run" "--service-id" "([^"\n]+)" "--service-scope" "(user|system)" "--service-environment-hash" "([^"\n]*)"$`)

func checkInstalledConfigRootOwnership(spec Spec) error {
	if spec.Account.HomeDir == "" || !filepath.IsAbs(spec.Account.HomeDir) {
		return errors.New("managed service account home directory is required for installed root ownership verification")
	}
	dirs := map[Scope]string{
		ScopeUser:   filepath.Join(spec.Account.HomeDir, ".config", "systemd", "user"),
		ScopeSystem: filepath.Join(string(filepath.Separator), "etc", "systemd", "system"),
	}
	return checkInstalledLinuxRootOwnership(spec, dirs)
}

func checkInstalledLinuxRootOwnership(spec Spec, dirs map[Scope]string) error {
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		dir := dirs[scope]
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("inspect installed %s services: %w", scope, err)
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if !installedLinuxUnitName.MatchString(entry.Name()) {
				continue
			}
			owner, err := parseInstalledLinuxUnit(root, entry.Name(), scope)
			if err == nil {
				if strings.HasPrefix(owner.id, "chatgpt-mcp-") {
					err = verifyHistoricalLinuxRootOwner(spec, owner)
				} else {
					err = verifyInstalledConfigRootOwner(spec, owner)
				}
			}
			if err != nil {
				_ = root.Close()
				return fmt.Errorf("inspect installed service %s: %w", entry.Name(), err)
			}
		}
		if err := root.Close(); err != nil {
			return err
		}
	}
	return nil
}

func parseInstalledLinuxUnit(root *os.Root, name string, scope Scope) (installedConfigRootOwner, error) {
	invalid := errors.New("installed CodeMCP unit definition is unverified")
	info, err := root.Lstat(name)
	if err != nil {
		return installedConfigRootOwner{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return installedConfigRootOwner{}, invalid
	}
	file, err := root.Open(name)
	if err != nil {
		return installedConfigRootOwner{}, err
	}
	opened, statErr := file.Stat()
	data, readErr := io.ReadAll(io.LimitReader(file, 64*1024+1))
	closeErr := file.Close()
	if statErr != nil || readErr != nil || closeErr != nil {
		return installedConfigRootOwner{}, fmt.Errorf("read installed CodeMCP unit: %v %v %v", statErr, readErr, closeErr)
	}
	fresh, err := root.Lstat(name)
	if err != nil || !opened.Mode().IsRegular() || !fresh.Mode().IsRegular() || !os.SameFile(info, opened) || !os.SameFile(opened, fresh) || len(data) > 64*1024 {
		return installedConfigRootOwner{}, invalid
	}
	match := installedLinuxExec.FindStringSubmatch(string(data))
	if len(match) != 6 || match[4] != string(scope) || name != match[3]+".service" || !filepath.IsAbs(match[1]) || !filepath.IsAbs(match[2]) || filepath.Clean(match[2]) != match[2] {
		return installedConfigRootOwner{}, invalid
	}
	account := Account{}
	if scope == ScopeSystem {
		for _, line := range strings.Split(string(data), "\n") {
			if value, ok := strings.CutPrefix(line, "User="); ok {
				account.Username = value
			}
			if value, ok := strings.CutPrefix(line, "Group="); ok {
				account.GID = value
			}
		}
		if account.Username == "" {
			return installedConfigRootOwner{}, invalid
		}
	}
	parsed := Spec{ID: match[3], Scope: scope, ConfigRoot: match[2], Binary: match[1], EnvironmentHash: match[5], Account: account}
	content := string(data)
	if strings.HasPrefix(parsed.ID, "chatgpt-mcp-") {
		content = strings.Replace(content, "\nDescription=ChatGPT MCP managed runtime\n", "\nDescription=CodeMCP managed runtime\n", 1)
	}
	if content != LinuxUnit(parsed) {
		return installedConfigRootOwner{}, invalid
	}
	return installedConfigRootOwner{id: parsed.ID, scope: parsed.Scope, configRoot: parsed.ConfigRoot}, nil
}

func verifyHistoricalLinuxRootOwner(spec Spec, owner installedConfigRootOwner) error {
	want := strings.Replace(ID(owner.configRoot, owner.scope), "cm-", "chatgpt-mcp-", 1)
	if owner.id != want {
		return fmt.Errorf("installed historical service %s has an inconsistent config root identity", owner.id)
	}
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
		return fmt.Errorf("config root is already owned by historical managed service %s using %s", owner.id, owner.configRoot)
	}
	return nil
}
