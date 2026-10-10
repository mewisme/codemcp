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

var brokenLaunchdName = regexp.MustCompile(`^me\.mewis\.(cm|chatgpt-mcp)-user-[a-f0-9]{12}\.plist$`)

var errLaunchdNotLoaded = errors.New("launchd service is not loaded")

type launchdInspect func(context.Context, string) (string, error)
type launchdExecute func(context.Context, ...string) error

type brokenLaunchdDefinition struct {
	BrokenServiceDefinition
	name       string
	definition string
	info       os.FileInfo
	loaded     bool
	state      string
}

func cleanupBrokenServiceDefinitions(ctx context.Context, options ServiceCleanupOptions) ([]BrokenServiceDefinition, error) {
	show := func(ctx context.Context, target string) (string, error) {
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		output, err := exec.CommandContext(probeCtx, "launchctl", "print", target).CombinedOutput()
		if err != nil {
			// launchctl reports an unregistered target as a nonzero exit. All
			// other failures (including an unavailable domain) must fail closed.
			if strings.Contains(string(output), "Could not find service") ||
				strings.Contains(string(output), "Could not find specified service") {
				return "", errLaunchdNotLoaded
			}
			return "", fmt.Errorf("inspect launchd service %s: %w: %s", target, err, strings.TrimSpace(string(output)))
		}
		return string(output), nil
	}
	run := func(ctx context.Context, args ...string) error {
		operationCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		output, err := exec.CommandContext(operationCtx, "launchctl", args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("launchctl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
		}
		return nil
	}
	return cleanupBrokenDarwinDefinitions(ctx, options, show, run)
}

func cleanupBrokenDarwinDefinitions(ctx context.Context, options ServiceCleanupOptions, show launchdInspect, run launchdExecute) ([]BrokenServiceDefinition, error) {
	if options.Apply && options.ServiceID == "" {
		return nil, errors.New("--apply requires --service-id to prevent bulk removal")
	}
	if options.ServiceID != "" && !brokenLaunchdName.MatchString("me.mewis."+options.ServiceID+".plist") {
		return nil, errors.New("invalid managed user service ID")
	}
	if !filepath.IsAbs(options.HomeDir) || filepath.Clean(options.HomeDir) != options.HomeDir {
		return nil, errors.New("an absolute, clean account home directory is required")
	}
	dir := filepath.Join(options.HomeDir, "Library", "LaunchAgents")
	dirInfo, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if options.Apply {
			return nil, fmt.Errorf("service %s is not a verified broken, inactive CodeMCP user service", options.ServiceID)
		}
		return []BrokenServiceDefinition{}, nil
	}
	if err != nil {
		return nil, err
	}
	if !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("launch agents directory must be a regular directory, not a symlink")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	domain := "gui/" + strconv.Itoa(os.Getuid())
	results := make([]BrokenServiceDefinition, 0)
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !brokenLaunchdName.MatchString(entry.Name()) {
			continue
		}
		id := strings.TrimSuffix(strings.TrimPrefix(entry.Name(), "me.mewis."), ".plist")
		if id == options.CurrentServiceID || (options.ServiceID != "" && id != options.ServiceID) {
			continue
		}
		target := domain + "/me.mewis." + id
		candidate, ok, err := inspectBrokenLaunchd(ctx, dir, id, target, show)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		if options.Apply {
			fresh, stillBroken, err := inspectBrokenLaunchd(ctx, dir, id, target, show)
			if err != nil {
				return nil, err
			}
			if !stillBroken || !sameBrokenLaunchd(candidate, fresh) {
				return nil, fmt.Errorf("service %s changed during cleanup; rescan before applying", id)
			}
			if candidate.loaded {
				// bootout (not kill or disable) removes an inactive registered
				// LaunchAgent without leaving a persistent disabled override.
				if err := run(ctx, "bootout", target); err != nil {
					return nil, err
				}
			}
			// Confirm bootout actually unloaded the job, and check the plist
			// and executable once more after launchd was modified.
			final, stillBroken, err := inspectBrokenLaunchd(ctx, dir, id, target, show)
			if err != nil {
				return nil, err
			}
			if !stillBroken || final.loaded || !sameBrokenLaunchdFile(candidate, final) {
				return nil, fmt.Errorf("service %s changed or remained loaded before removal", id)
			}
			root, err := os.OpenRoot(dir)
			if err != nil {
				return nil, err
			}
			err = removeVerifiedLaunchdPlist(root, candidate)
			closeErr := root.Close()
			if err != nil {
				return nil, err
			}
			if closeErr != nil {
				return nil, closeErr
			}
			candidate.Removed = true
		}
		results = append(results, candidate.BrokenServiceDefinition)
	}
	if options.Apply && len(results) == 0 {
		return nil, fmt.Errorf("service %s is not a verified broken, inactive CodeMCP user service", options.ServiceID)
	}
	return results, nil
}

func sameBrokenLaunchdFile(a, b brokenLaunchdDefinition) bool {
	return a.definition == b.definition && os.SameFile(a.info, b.info) &&
		a.Binary == b.Binary && a.ConfigRoot == b.ConfigRoot && a.Reason == b.Reason
}

func sameBrokenLaunchd(a, b brokenLaunchdDefinition) bool {
	return sameBrokenLaunchdFile(a, b) && a.loaded == b.loaded && a.state == b.state
}

func removeVerifiedLaunchdPlist(root *os.Root, candidate brokenLaunchdDefinition) error {
	// Opening through Root confines the filename to LaunchAgents. Verify the
	// inode and contents again after acquiring the directory handle; a
	// substituted symlink never gets followed or removed.
	info, err := root.Lstat(candidate.name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !os.SameFile(info, candidate.info) {
		return fmt.Errorf("service %s definition changed before removal", candidate.ID)
	}
	file, err := root.Open(candidate.name)
	if err != nil {
		return err
	}
	data, readErr := io.ReadAll(io.LimitReader(file, 64*1024+1))
	closeErr := file.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	if len(data) > 64*1024 || string(data) != candidate.definition {
		return fmt.Errorf("service %s definition changed before removal", candidate.ID)
	}
	info, err = root.Lstat(candidate.name)
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(info, candidate.info) {
		return fmt.Errorf("service %s definition changed before removal", candidate.ID)
	}
	return root.Remove(candidate.name)
}

func inspectBrokenLaunchd(ctx context.Context, dir, id, target string, show launchdInspect) (brokenLaunchdDefinition, bool, error) {
	name := "me.mewis." + id + ".plist"
	path := filepath.Join(dir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return brokenLaunchdDefinition{}, false, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return brokenLaunchdDefinition{}, false, err
	}
	if len(data) > 64*1024 {
		return brokenLaunchdDefinition{}, false, nil
	}
	label, args, ok := parseCleanupLaunchdPlist(data)
	if !ok || label != "me.mewis."+id || len(args) != 11 {
		return brokenLaunchdDefinition{}, false, nil
	}
	binary, configRoot := args[0], args[2]
	if !filepath.IsAbs(binary) || !filepath.IsAbs(configRoot) ||
		filepath.Clean(binary) != binary || filepath.Clean(configRoot) != configRoot {
		return brokenLaunchdDefinition{}, false, nil
	}
	switch filepath.Base(binary) {
	case "cm", "codemcp", "chatgpt-mcp":
	default:
		return brokenLaunchdDefinition{}, false, nil
	}
	wantID := ID(configRoot, ScopeUser)
	if strings.HasPrefix(id, "chatgpt-mcp-") {
		wantID = strings.Replace(wantID, "cm-user-", "chatgpt-mcp-user-", 1)
	}
	if id != wantID {
		return brokenLaunchdDefinition{}, false, nil
	}
	spec := Spec{ID: id, Scope: ScopeUser, Binary: binary, ConfigRoot: configRoot, EnvironmentHash: args[10]}
	// The current and v0.2.4 launchd generators use the same exact template.
	// A byte-for-byte regeneration proves all keys, arguments, and the
	// per-user scope; filename and Label alone are never ownership proof.
	if string(data) != DarwinPlist(spec) {
		return brokenLaunchdDefinition{}, false, nil
	}
	output, err := show(ctx, target)
	loaded := !errors.Is(err, errLaunchdNotLoaded)
	if err != nil && loaded {
		return brokenLaunchdDefinition{}, false, err
	}
	state := ""
	if loaded {
		var inactive bool
		inactive, state = inactiveLaunchdPrint(output, path, binary)
		if !inactive {
			return brokenLaunchdDefinition{}, false, nil
		}
	}
	stat, err := os.Stat(binary)
	reason := ""
	switch {
	case errors.Is(err, os.ErrNotExist):
		reason = "executable no longer exists"
	case err != nil:
		return brokenLaunchdDefinition{}, false, err
	case !stat.Mode().IsRegular() || stat.Mode().Perm()&0111 == 0:
		reason = "executable is not runnable"
	default:
		return brokenLaunchdDefinition{}, false, nil
	}
	return brokenLaunchdDefinition{
		BrokenServiceDefinition: BrokenServiceDefinition{
			ID: id, Scope: ScopeUser, ConfigRoot: configRoot, Binary: binary, Reason: reason,
		},
		name: name, definition: string(data), info: info, loaded: loaded, state: state,
	}, true, nil
}

func inactiveLaunchdPrint(output, path, binary string) (bool, string) {
	fields := map[string]string{}
	for _, line := range strings.Split(output, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), " = ")
		if !ok {
			continue
		}
		switch key {
		case "state", "pid", "path", "program", "active count":
			// Ambiguous or repeated launchd fields are not reliable evidence.
			if _, exists := fields[key]; exists {
				return false, ""
			}
			fields[key] = strings.TrimSpace(value)
		}
	}
	if fields["path"] != path {
		return false, ""
	}
	if fields["program"] != binary {
		return false, ""
	}
	active, err := strconv.Atoi(fields["active count"])
	if err != nil || active != 0 {
		return false, ""
	}
	if pidText, present := fields["pid"]; present {
		pid, err := strconv.Atoi(pidText)
		if err != nil || pid != 0 {
			return false, ""
		}
	}
	switch fields["state"] {
	case "waiting", "stopped", "exited", "not running":
		return true, fields["state"]
	default:
		return false, ""
	}
}

func parseCleanupLaunchdPlist(data []byte) (string, []string, bool) {
	decoder := xml.NewDecoder(strings.NewReader(string(data)))
	var label, key string
	var args []string
	inArgs := false
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return label, args, true
		}
		if err != nil {
			return "", nil, false
		}
		switch element := token.(type) {
		case xml.StartElement:
			switch element.Name.Local {
			case "key":
				if err := decoder.DecodeElement(&key, &element); err != nil {
					return "", nil, false
				}
			case "array":
				if key == "ProgramArguments" {
					inArgs = true
				}
			case "string":
				var value string
				if err := decoder.DecodeElement(&value, &element); err != nil {
					return "", nil, false
				}
				if inArgs {
					args = append(args, value)
				} else if key == "Label" {
					label = value
				}
			}
		case xml.EndElement:
			if element.Name.Local == "array" {
				inArgs = false
			}
		}
	}
}
