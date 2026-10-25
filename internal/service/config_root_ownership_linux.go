//go:build linux

package service

import (
	"context"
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

var installedLinuxUnitName = regexp.MustCompile(`^(cm|chatgpt-mcp)-(user|system)-[a-f0-9]{12}\.service$`)
var installedLinuxExec = regexp.MustCompile(`(?m)^ExecStart="((?:\\.|[^"\\\n])*)" "--config-dir" "((?:\\.|[^"\\\n])*)" "_service" "run" "--service-id" "((?:\\.|[^"\\\n])*)" "--service-scope" "(user|system)" "--service-environment-hash" "((?:\\.|[^"\\\n])*)"$`)

type installedLinuxShow func(context.Context, ...string) (string, error)

type installedLinuxOutput struct{ strings.Builder }

func (output *installedLinuxOutput) Write(data []byte) (int, error) {
	if output.Len()+len(data) > 64*1024 {
		return 0, errors.New("systemctl show output exceeds verification limit")
	}
	return output.Builder.Write(data)
}

func inspectInstalledLinuxSystemd(ctx context.Context, args ...string) (string, error) {
	var output installedLinuxOutput
	command := exec.CommandContext(ctx, "systemctl", args...)
	command.Stdout, command.Stderr = &output, &output
	err := command.Run()
	if err != nil {
		return "", fmt.Errorf("systemctl show: %w: %.512s", err, strings.TrimSpace(output.String()))
	}
	return output.String(), nil
}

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
	return checkInstalledLinuxRootOwnershipWithShow(spec, dirs, inspectInstalledLinuxSystemd)
}

func checkInstalledLinuxRootOwnershipWithShow(spec Spec, dirs map[Scope]string, show installedLinuxShow) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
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
		if scope == spec.Scope && installedLinuxUnitName.MatchString(spec.ID+".service") {
			if err := inspectInstalledLinuxDropIns(root, spec.ID+".service"); err != nil {
				_ = root.Close()
				return fmt.Errorf("inspect requested service %s: %w", spec.ID, err)
			}
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".service.d") && installedLinuxUnitName.MatchString(strings.TrimSuffix(entry.Name(), ".d")) {
				if err := inspectInstalledLinuxDropIn(root, entry.Name()); err != nil {
					_ = root.Close()
					return fmt.Errorf("inspect installed service %s: %w", entry.Name(), err)
				}
				continue
			}
			if !installedLinuxUnitName.MatchString(entry.Name()) {
				continue
			}
			parsed, err := parseInstalledLinuxUnit(root, entry.Name(), scope)
			if err == nil {
				err = inspectInstalledLinuxDropIns(root, entry.Name())
			}
			if err == nil {
				err = verifyLoadedLinuxUnit(ctx, scope, filepath.Join(dir, entry.Name()), parsed, show)
			}
			if err == nil {
				owner := installedConfigRootOwner{id: parsed.ID, scope: parsed.Scope, configRoot: parsed.ConfigRoot}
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

func verifyLoadedLinuxUnit(ctx context.Context, scope Scope, fragment string, spec Spec, show installedLinuxShow) error {
	if show == nil {
		return errors.New("systemd loaded-unit verification is unavailable")
	}
	args := []string{"--no-pager", "show", spec.ID + ".service",
		"--property=Id", "--property=LoadState", "--property=FragmentPath",
		"--property=DropInPaths", "--property=ExecStart", "--property=Transient",
		"--property=NeedDaemonReload"}
	if scope == ScopeUser {
		args = append([]string{"--user"}, args...)
	}
	output, err := show(ctx, args...)
	if err != nil {
		return fmt.Errorf("cannot verify systemd loaded unit %s: %w", spec.ID, err)
	}
	if len(output) > 64*1024 {
		return errors.New("systemd loaded unit response exceeds verification limit")
	}
	fields := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSuffix(output, "\n"), "\n") {
		key, value, ok := strings.Cut(strings.TrimSuffix(line, "\r"), "=")
		if !ok || key == "" {
			return fmt.Errorf("unverifiable systemd loaded unit %s", spec.ID)
		}
		if _, duplicate := fields[key]; duplicate {
			return fmt.Errorf("duplicate systemd property %s for %s", key, spec.ID)
		}
		fields[key] = value
	}
	if fields["Id"] != spec.ID+".service" || fields["LoadState"] != "loaded" ||
		fields["FragmentPath"] != fragment || fields["DropInPaths"] != "" ||
		fields["Transient"] != "no" || fields["NeedDaemonReload"] != "no" ||
		!matchesLoadedLinuxExec(fields["ExecStart"], spec) {
		return fmt.Errorf("systemd loaded unit %s does not match its verified installed definition", spec.ID)
	}
	return nil
}

func matchesLoadedLinuxExec(value string, spec Spec) bool {
	args := append([]string{spec.Binary}, Args(spec)...)
	for _, arg := range args {
		if strings.ContainsAny(arg, " \t\r\n\\;\"'") {
			return false
		}
	}
	value = strings.TrimSpace(value)
	if !strings.HasPrefix(value, "{") || !strings.HasSuffix(value, "}") ||
		strings.Count(value, "{") != 1 || strings.Count(value, "}") != 1 {
		return false
	}
	parts := strings.Split(strings.TrimSpace(value[1:len(value)-1]), ";")
	fields := make(map[string]string)
	for _, part := range parts {
		key, field, ok := strings.Cut(strings.TrimLeft(part, " \t"), "=")
		if !ok || key == "" {
			return false
		}
		if key == "argv[]" {
			field = strings.TrimSuffix(field, " ")
		} else {
			field = strings.TrimSpace(field)
		}
		if _, duplicate := fields[key]; duplicate {
			return false
		}
		fields[key] = field
	}
	return fields["path"] == spec.Binary && fields["argv[]"] == strings.Join(args, " ") &&
		(fields["ignore_errors"] == "no" || fields["ignore_errors"] == "false") &&
		(fields["flags"] == "" || fields["flags"] == "none" || fields["flags"] == "0")
}

func inspectInstalledLinuxDropIns(root *os.Root, name string) error {
	stem := strings.TrimSuffix(name, ".service")
	for {
		if err := inspectInstalledLinuxDropIn(root, stem+".service.d"); err != nil {
			return err
		}
		index := strings.LastIndexByte(strings.TrimSuffix(stem, "-"), '-')
		if index < 0 {
			return nil
		}
		stem = stem[:index+1]
	}
}

func inspectInstalledLinuxDropIn(root *os.Root, name string) error {
	invalid := errors.New("installed CodeMCP unit has an unverified systemd drop-in")
	before, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !before.IsDir() {
		return invalid
	}
	folder, err := root.Open(name)
	if err != nil {
		return err
	}
	opened, err := folder.Stat()
	if err != nil || !opened.IsDir() || !os.SameFile(before, opened) {
		_ = folder.Close()
		return invalid
	}
	for {
		entries, readErr := folder.ReadDir(32)
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".conf") {
				_ = folder.Close()
				return fmt.Errorf("%w: %s", invalid, filepath.Join(name, entry.Name()))
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = folder.Close()
			return readErr
		}
	}
	closeErr := folder.Close()
	after, statErr := root.Lstat(name)
	if closeErr != nil || statErr != nil || !after.IsDir() || !os.SameFile(opened, after) {
		return invalid
	}
	return nil
}

func parseInstalledLinuxUnit(root *os.Root, name string, scope Scope) (Spec, error) {
	invalid := errors.New("installed CodeMCP unit definition is unverified")
	info, err := root.Lstat(name)
	if err != nil {
		return Spec{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return Spec{}, invalid
	}
	file, err := root.Open(name)
	if err != nil {
		return Spec{}, err
	}
	opened, statErr := file.Stat()
	data, readErr := io.ReadAll(io.LimitReader(file, 64*1024+1))
	closeErr := file.Close()
	if statErr != nil || readErr != nil || closeErr != nil {
		return Spec{}, fmt.Errorf("read installed CodeMCP unit: %v %v %v", statErr, readErr, closeErr)
	}
	fresh, err := root.Lstat(name)
	if err != nil || !opened.Mode().IsRegular() || !fresh.Mode().IsRegular() || !os.SameFile(info, opened) || !os.SameFile(opened, fresh) || len(data) > 64*1024 {
		return Spec{}, invalid
	}
	match := installedLinuxExec.FindStringSubmatch(string(data))
	if len(match) != 6 {
		return Spec{}, invalid
	}
	decoded := make([]string, 5)
	for i := range decoded {
		decoded[i], err = strconv.Unquote(`"` + match[i+1] + `"`)
		if err != nil {
			return Spec{}, invalid
		}
	}
	if decoded[3] != string(scope) || name != decoded[2]+".service" || !filepath.IsAbs(decoded[0]) || !filepath.IsAbs(decoded[1]) || filepath.Clean(decoded[1]) != decoded[1] {
		return Spec{}, invalid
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
			return Spec{}, invalid
		}
	}
	parsed := Spec{ID: decoded[2], Scope: scope, ConfigRoot: decoded[1], Binary: decoded[0], EnvironmentHash: decoded[4], Account: account}
	content := string(data)
	if strings.HasPrefix(parsed.ID, "chatgpt-mcp-") {
		content = strings.Replace(content, "\nDescription=ChatGPT MCP managed runtime\n", "\nDescription=CodeMCP managed runtime\n", 1)
	}
	if content != LinuxUnit(parsed) {
		return Spec{}, invalid
	}
	return parsed, nil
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
