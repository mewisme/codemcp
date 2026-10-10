//go:build windows

package service

import (
	"context"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

var windowsManagedID = regexp.MustCompile(`^(cm|chatgpt-mcp)-user-[0-9a-f]{12}$`)

type windowsCleanupBackend interface {
	List(context.Context) ([]string, error)
	XML(context.Context, string) (string, error)
	State(context.Context, string) (string, error)
	Delete(context.Context, string) error
}
type windowsCleanupCommands struct{}

func windowsCleanupCommand(ctx context.Context, name string, args ...string) (string, error) {
	commandCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(commandCtx, name, args...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}
func (windowsCleanupCommands) List(ctx context.Context) ([]string, error) {
	out, err := windowsCleanupCommand(ctx, "schtasks.exe", "/Query", "/FO", "CSV", "/NH")
	if err != nil {
		return nil, err
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(out, "\ufeff"))).ReadAll()
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, row := range rows {
		if len(row) < 1 {
			continue
		}
		id := strings.TrimPrefix(row[0], `\`)
		if windowsManagedID.MatchString(id) {
			ids = append(ids, id)
		}
	}
	return ids, nil
}
func (windowsCleanupCommands) XML(ctx context.Context, id string) (string, error) {
	return windowsCleanupCommand(ctx, "schtasks.exe", "/Query", "/TN", id, "/XML")
}
func (windowsCleanupCommands) State(ctx context.Context, id string) (string, error) {
	// Query the scheduler API rather than localized schtasks text.
	script := `$ErrorActionPreference='Stop'; (Get-ScheduledTask -TaskName '` + id + `' -TaskPath '\').State.ToString()`
	return windowsCleanupCommand(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
}
func (windowsCleanupCommands) Delete(ctx context.Context, id string) error {
	_, err := windowsCleanupCommand(ctx, "schtasks.exe", "/Delete", "/TN", id, "/F")
	return err
}

type windowsTaskDefinition struct {
	XMLName      xml.Name `xml:"Task"`
	Registration struct {
		Description string `xml:"Description"`
	} `xml:"RegistrationInfo"`
	Triggers struct {
		Logon struct {
			UserID string `xml:"UserId"`
		} `xml:"LogonTrigger"`
	} `xml:"Triggers"`
	Principals struct {
		Principal []struct {
			UserID    string `xml:"UserId"`
			LogonType string `xml:"LogonType"`
			RunLevel  string `xml:"RunLevel"`
		} `xml:"Principal"`
	} `xml:"Principals"`
	Settings struct {
		Hidden bool `xml:"Hidden"`
	} `xml:"Settings"`
	Actions struct {
		Exec []struct {
			Command   string `xml:"Command"`
			Arguments string `xml:"Arguments"`
		} `xml:"Exec"`
	} `xml:"Actions"`
}

func cleanupBrokenServiceDefinitions(ctx context.Context, o ServiceCleanupOptions) ([]BrokenServiceDefinition, error) {
	return cleanupBrokenWindowsDefinitions(ctx, o, windowsCleanupCommands{})
}
func cleanupBrokenWindowsDefinitions(ctx context.Context, o ServiceCleanupOptions, b windowsCleanupBackend) ([]BrokenServiceDefinition, error) {
	if o.Apply && o.ServiceID == "" {
		return nil, errors.New("--apply requires --service-id")
	}
	if o.ServiceID != "" && !windowsManagedID.MatchString(o.ServiceID) {
		return nil, errors.New("invalid managed user service ID")
	}
	if o.HomeDir == "" || !filepath.IsAbs(o.HomeDir) {
		return nil, errors.New("absolute home directory required")
	}
	ids, err := b.List(ctx)
	if err != nil {
		return nil, err
	}
	results := []BrokenServiceDefinition{}
	for _, id := range ids {
		if !windowsManagedID.MatchString(id) || id == o.CurrentServiceID || (o.ServiceID != "" && o.ServiceID != id) {
			continue
		}
		item, signature, ok, err := inspectBrokenWindowsTask(ctx, id, o.HomeDir, b)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		if o.Apply {
			fresh, newSignature, valid, err := inspectBrokenWindowsTask(ctx, id, o.HomeDir, b)
			if err != nil {
				return nil, err
			}
			if !valid || fresh != item || signature != newSignature {
				return nil, fmt.Errorf("task %s changed before deletion", id)
			}
			if err := b.Delete(ctx, id); err != nil {
				return nil, err
			}
			item.Removed = true
		}
		results = append(results, item)
	}
	if o.Apply && len(results) == 0 {
		return nil, fmt.Errorf("task %s is not a verified broken inactive managed user service", o.ServiceID)
	}
	return results, nil
}
func inspectBrokenWindowsTask(ctx context.Context, id, home string, b windowsCleanupBackend) (BrokenServiceDefinition, string, bool, error) {
	empty := BrokenServiceDefinition{}
	raw, err := b.XML(ctx, id)
	if err != nil {
		return empty, "", false, err
	}
	if len(raw) > 128*1024 {
		return empty, "", false, nil
	}
	var task windowsTaskDefinition
	if err := xml.Unmarshal([]byte(raw), &task); err != nil {
		return empty, "", false, err
	}
	if task.XMLName.Local != "Task" || task.Registration.Description != "CodeMCP managed runtime" && task.Registration.Description != "ChatGPT MCP managed runtime" || len(task.Actions.Exec) != 1 ||
		len(task.Principals.Principal) != 1 || task.Principals.Principal[0].LogonType != "InteractiveToken" ||
		task.Principals.Principal[0].RunLevel != "LeastPrivilege" || !task.Settings.Hidden ||
		task.Principals.Principal[0].UserID == "" || !strings.EqualFold(task.Triggers.Logon.UserID, task.Principals.Principal[0].UserID) {
		return empty, "", false, nil
	}
	action := task.Actions.Exec[0]
	if !strings.EqualFold(filepath.Base(action.Command), "wscript.exe") {
		return empty, "", false, nil
	}
	// Task arguments must be precisely the generated wscript launcher invocation.
	prefix := `//B //NoLogo `
	if !strings.HasPrefix(action.Arguments, prefix) {
		return empty, "", false, nil
	}
	launcher := strings.Trim(strings.TrimPrefix(action.Arguments, prefix), `"`)
	if !filepath.IsAbs(launcher) {
		return empty, "", false, nil
	}
	root := filepath.Dir(launcher)
	if filepath.Clean(launcher) != filepath.Join(root, ".service-launcher-"+id+".vbs") || !strings.HasPrefix(strings.ToLower(root), strings.ToLower(filepath.Clean(home)+string(filepath.Separator))) {
		return empty, "", false, nil
	}
	expected := ID(root, ScopeUser)
	if strings.HasPrefix(id, "chatgpt-mcp-") {
		expected = strings.Replace(expected, "cm-user-", "chatgpt-mcp-user-", 1)
	}
	if expected != id {
		return empty, "", false, nil
	}
	state, err := b.State(ctx, id)
	if err != nil {
		return empty, "", false, err
	}
	state = strings.TrimSpace(state)
	if state != "Ready" && state != "Disabled" {
		return empty, "", false, nil
	}
	// The original task remains verifiably CodeMCP-owned even when its
	// associated launcher script was removed. Its generated name (hash of
	// config root), script path, restricted task principal and action must
	// all match before cleanup may remove a missing-launcher task.
	if _, statErr := os.Lstat(launcher); errors.Is(statErr, os.ErrNotExist) {
		return BrokenServiceDefinition{ID: id, Scope: ScopeUser, ConfigRoot: root, Binary: launcher,
			Reason: "managed task launcher no longer exists"}, raw + "\n" + state + "\nmissing-launcher", true, nil
	} else if statErr != nil {
		return empty, "", false, statErr
	}
	launcherInfo, err := os.Lstat(launcher)
	if err != nil || !launcherInfo.Mode().IsRegular() {
		return empty, "", false, err
	}
	data, err := os.ReadFile(launcher)
	if err != nil {
		return empty, "", false, nil
	}
	if len(data) < 2 || len(data) > 65536 || data[0] != 0xff || data[1] != 0xfe || (len(data)-2)%2 != 0 {
		return empty, "", false, nil
	}
	units := make([]uint16, (len(data)-2)/2)
	for i := range units {
		units[i] = uint16(data[2+i*2]) | uint16(data[3+i*2])<<8
	}
	script := string(utf16.Decode(units))
	// Reconstruct the exact launcher bytes from its command fields; arbitrary scripts never qualify.
	marker := `exitCode = shell.Run("`
	start := strings.Index(script, marker)
	if start < 0 {
		return empty, "", false, nil
	}
	tail := script[start+len(marker):]
	end := strings.Index(tail, `", 0, True)`)
	if end < 0 {
		return empty, "", false, nil
	}
	line := strings.ReplaceAll(tail[:end], `""`, `"`)
	// Windows quoting is generated by windowsCommandLine; require canonical round-trip.
	args, ok := parseWindowsCleanupArgs(line)
	if !ok || len(args) != 11 || args[1] != "--config-dir" || args[2] != root || args[3] != "_service" || args[4] != "run" || args[5] != "--service-id" || args[6] != id || args[7] != "--service-scope" || args[8] != "user" || args[9] != "--service-environment-hash" {
		return empty, "", false, nil
	}
	binary := args[0]
	if !filepath.IsAbs(binary) || !strings.EqualFold(filepath.Ext(binary), ".exe") || windowsCommandLine(args) != line {
		return empty, "", false, nil
	}
	spec := Spec{ID: id, Scope: ScopeUser, ConfigRoot: root, Binary: binary, EnvironmentHash: args[10], Account: Account{HomeDir: home}}
	if string(windowsLauncherBytes(spec)) != string(data) {
		return empty, "", false, nil
	}
	info, err := os.Stat(binary)
	if err == nil && info.Mode().IsRegular() {
		return empty, "", false, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return empty, "", false, err
	}
	reason := "executable no longer exists"
	if err == nil {
		reason = "executable is not a regular file"
	}
	return BrokenServiceDefinition{ID: id, Scope: ScopeUser, ConfigRoot: root, Binary: binary, Reason: reason}, raw + "\n" + state + "\n" + string(data), true, nil
}

func parseWindowsCleanupArgs(s string) ([]string, bool) {
	var args []string
	for len(s) > 0 {
		s = strings.TrimLeft(s, " \t")
		if s == "" {
			break
		}
		var out strings.Builder
		quoted := false
		for len(s) > 0 {
			if !quoted && (s[0] == ' ' || s[0] == '\t') {
				break
			}
			slashes := 0
			for slashes < len(s) && s[slashes] == '\\' {
				slashes++
			}
			s = s[slashes:]
			if len(s) > 0 && s[0] == '"' {
				out.WriteString(strings.Repeat(`\`, slashes/2))
				if slashes%2 == 1 {
					out.WriteByte('"')
				} else {
					quoted = !quoted
				}
				s = s[1:]
				continue
			}
			out.WriteString(strings.Repeat(`\`, slashes))
			if len(s) == 0 {
				break
			}
			out.WriteByte(s[0])
			s = s[1:]
		}
		if quoted {
			return nil, false
		}
		args = append(args, out.String())
	}
	return args, true
}
