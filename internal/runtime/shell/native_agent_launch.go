package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlplane"
)

var ErrNativeAgentLauncherUnavailable = errors.New("protected native agent worker launcher is unavailable")

type nativeEnvironmentGrant struct {
	entries []string
}

type NativeAgentLauncher interface {
	// Each method must enforce the OS-level native worker principal boundary.
	// A same-user exec.Cmd, temporary HOME or environment filter is insufficient.
	PrepareForeground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error)
	PrepareBackground(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error)
}

type nativeAdmissionPreflight interface {
	CheckNativeAdmission(context.Context) error
}

func checkNativeAdmissionPreflight(ctx context.Context, launcher NativeAgentLauncher) error {
	if launcher == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if preflight, ok := launcher.(nativeAdmissionPreflight); ok {
		if err := preflight.CheckNativeAdmission(ctx); err != nil {
			return err
		}
		return ctx.Err()
	}
	return fmt.Errorf("%w: native launcher does not expose protected broker readiness", ErrNativeAgentLauncherUnavailable)
}

func validateNativeAgentRequest(ctx context.Context, request AgentProcessRequest, command *exec.Cmd) error {
	identity, managed := AgentIdentityFromContext(ctx)
	if !managed || identity.key() == "" || identity != request.Identity {
		return fmt.Errorf("%w: managed agent identity does not match execution context", ErrNativeAgentLauncherUnavailable)
	}
	if strings.TrimSpace(request.WorkspaceID) == "" || command == nil || command.Path == "" || command.Process != nil {
		return fmt.Errorf("%w: invalid workspace or executable", ErrNativeAgentLauncherUnavailable)
	}
	if !filepath.IsAbs(request.WorkspaceRoot) || !filepath.IsAbs(request.CWD) || !filepath.IsAbs(command.Dir) || !filepath.IsAbs(request.AgentRoot) {
		return fmt.Errorf("%w: native worker paths must be absolute", ErrNativeAgentLauncherUnavailable)
	}
	root, err := filepath.EvalSymlinks(request.WorkspaceRoot)
	if err != nil {
		return fmt.Errorf("%w: resolve native workspace root: %v", ErrNativeAgentLauncherUnavailable, err)
	}
	cwd, err := filepath.EvalSymlinks(request.CWD)
	if err != nil {
		return fmt.Errorf("%w: resolve native working directory: %v", ErrNativeAgentLauncherUnavailable, err)
	}
	commandDir, err := filepath.EvalSymlinks(command.Dir)
	if err != nil {
		return fmt.Errorf("%w: resolve native command directory: %v", ErrNativeAgentLauncherUnavailable, err)
	}
	agentRoot, err := filepath.EvalSymlinks(request.AgentRoot)
	if err != nil {
		return fmt.Errorf("%w: resolve private native agent state: %v", ErrNativeAgentLauncherUnavailable, err)
	}
	agentRootInfo, err := os.Lstat(request.AgentRoot)
	if err != nil || !agentRootInfo.IsDir() || agentRootInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: native worker root is redirected or is not a real directory", ErrNativeAgentLauncherUnavailable)
	}
	protected := []string{configformat.RootPath()}
	if home, homeErr := os.UserHomeDir(); homeErr == nil && home != "" {
		protected = append(protected, home)
	}
	for _, forbidden := range protected {
		if !filepath.IsAbs(forbidden) {
			continue
		}
		resolved, resolveErr := filepath.EvalSymlinks(forbidden)
		if resolveErr != nil {
			resolved = filepath.Clean(forbidden)
		}
		if pathWithinRoot(agentRoot, resolved) || pathWithinRoot(resolved, agentRoot) {
			return fmt.Errorf("%w: native agent state overlaps operator private files", ErrNativeAgentLauncherUnavailable)
		}
	}
	toAgent, err := filepath.Rel(root, agentRoot)
	if err != nil {
		return fmt.Errorf("%w: private native agent state cannot be compared to the workspace", ErrNativeAgentLauncherUnavailable)
	}
	toWorkspace, err := filepath.Rel(agentRoot, root)
	if err != nil || toAgent == "." || toWorkspace == "." ||
		(toAgent != ".." && !strings.HasPrefix(toAgent, ".."+string(filepath.Separator))) ||
		(toWorkspace != ".." && !strings.HasPrefix(toWorkspace, ".."+string(filepath.Separator))) {
		return fmt.Errorf("%w: native agent state overlaps the workspace", ErrNativeAgentLauncherUnavailable)
	}
	relative, err := filepath.Rel(root, cwd)
	commandRelative, commandErr := filepath.Rel(cwd, commandDir)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || commandErr != nil || commandRelative != "." {
		return fmt.Errorf("%w: native worker working directory is outside its workspace", ErrNativeAgentLauncherUnavailable)
	}
	if request.environmentGrant != nil {
		baseline := request.environmentGrant.entries
		enriched := &exec.Cmd{Env: slices.Clone(baseline)}
		appendNativeToolchainEnvironment(request.AgentRoot, enriched)
		if !slices.Equal(command.Env, baseline) && !slices.Equal(command.Env, enriched.Env) {
			return fmt.Errorf("%w: native environment differs from the approved execution snapshot", ErrNativeAgentLauncherUnavailable)
		}
	}
	if err := validateNativeAgentEnvironmentWithGrant(request.AgentRoot, command.Env, request.environmentGrant); err != nil {
		return err
	}
	appendNativeToolchainEnvironment(request.AgentRoot, command)
	return validateNativeAgentEnvironmentWithGrant(request.AgentRoot, command.Env, request.environmentGrant)
}

type nativeToolchainVariable struct {
	name string
	path string
}

func nativeToolchainVariables(agentRoot string) []nativeToolchainVariable {
	home := filepath.Join(agentRoot, "home")
	cache := filepath.Join(home, ".cache")
	return []nativeToolchainVariable{
		{"BUN_INSTALL_CACHE_DIR", filepath.Join(cache, "bun")},
		{"CARGO_HOME", filepath.Join(home, ".cargo")},
		{"CCACHE_DIR", filepath.Join(cache, "ccache")},
		{"COREPACK_HOME", filepath.Join(cache, "corepack")},
		{"DENO_DIR", filepath.Join(cache, "deno")},
		{"DOTNET_CLI_HOME", home},
		{"GOCACHE", filepath.Join(cache, "go-build")},
		{"GOMODCACHE", filepath.Join(home, "go", "pkg", "mod")},
		{"GOPATH", filepath.Join(home, "go")},
		{"GRADLE_USER_HOME", filepath.Join(home, ".gradle")},
		{"NPM_CONFIG_CACHE", filepath.Join(cache, "npm")},
		{"NPM_CONFIG_PREFIX", filepath.Join(home, ".local")},
		{"NUGET_PACKAGES", filepath.Join(cache, "nuget", "packages")},
		{"PIP_CACHE_DIR", filepath.Join(cache, "pip")},
		{"PNPM_HOME", filepath.Join(home, ".local", "share", "pnpm")},
		{"PYTHONPYCACHEPREFIX", filepath.Join(cache, "python", "pycache")},
		{"PYTHONUSERBASE", filepath.Join(home, ".local")},
		{"RUSTUP_HOME", filepath.Join(home, ".rustup")},
		{"SCCACHE_DIR", filepath.Join(cache, "sccache")},
		{"UV_CACHE_DIR", filepath.Join(cache, "uv")},
		{"YARN_CACHE_FOLDER", filepath.Join(cache, "yarn")},
	}
}

func appendNativeToolchainEnvironment(agentRoot string, command *exec.Cmd) {
	existing := make(map[string]bool, len(command.Env))
	for index, entry := range command.Env {
		name, value, _ := strings.Cut(entry, "=")
		existing[strings.ToUpper(name)] = true
		if strings.EqualFold(name, "PATH") {
			home := filepath.Join(agentRoot, "home")
			privateBins := []string{
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".cargo", "bin"),
				filepath.Join(home, "go", "bin"),
				filepath.Join(home, ".local", "share", "pnpm"),
			}
			command.Env[index] = name + "=" + strings.Join(mergeExecutablePath(privateBins, filepath.SplitList(value)), string(os.PathListSeparator))
		}
	}
	for _, variable := range nativeToolchainVariables(agentRoot) {
		if !existing[variable.name] {
			command.Env = append(command.Env, variable.name+"="+variable.path)
		}
	}
}

func validateNativeAgentEnvironment(agentRoot string, entries []string) error {
	return validateNativeAgentEnvironmentWithGrant(agentRoot, entries, nil)
}

func validateNativeAgentEnvironmentWithGrant(agentRoot string, entries []string, grant *nativeEnvironmentGrant) error {
	values := make(map[string]string, len(entries))
	for _, entry := range entries {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(name) == "" {
			return fmt.Errorf("%w: malformed native worker environment", ErrNativeAgentLauncherUnavailable)
		}
		key := strings.ToUpper(name)
		if _, exists := values[key]; exists {
			return fmt.Errorf("%w: duplicate native worker environment variable", ErrNativeAgentLauncherUnavailable)
		}
		values[key] = value
	}
	home := filepath.Join(agentRoot, "home")
	required := map[string]string{
		"HOME":              home,
		"CM_CONFIG_DIR":     filepath.Join(home, ".cm"),
		"XDG_CONFIG_HOME":   filepath.Join(home, ".config"),
		"XDG_DATA_HOME":     filepath.Join(home, ".local", "share"),
		"XDG_STATE_HOME":    filepath.Join(home, ".local", "state"),
		"XDG_CACHE_HOME":    filepath.Join(home, ".cache"),
		"XDG_RUNTIME_DIR":   filepath.Join(agentRoot, "run"),
		"TMPDIR":            filepath.Join(agentRoot, "tmp"),
		"TMP":               filepath.Join(agentRoot, "tmp"),
		"TEMP":              filepath.Join(agentRoot, "tmp"),
		"GIT_CONFIG_GLOBAL": filepath.Join(home, ".config", "git", "config"),
	}
	if runtime.GOOS == "windows" {
		required["USERPROFILE"] = home
		required["APPDATA"] = filepath.Join(home, "AppData", "Roaming")
		required["LOCALAPPDATA"] = filepath.Join(home, "AppData", "Local")
	}
	for key, expected := range required {
		value, ok := values[key]
		if !ok || !filepath.IsAbs(value) {
			return fmt.Errorf("%w: native worker %s is not assigned to its private state", ErrNativeAgentLauncherUnavailable, key)
		}
		relative, err := filepath.Rel(expected, value)
		if err != nil || relative != "." {
			return fmt.Errorf("%w: native worker %s escapes its private state", ErrNativeAgentLauncherUnavailable, key)
		}
	}
	allowed := map[string]bool{
		"PATH": true, "PATHEXT": true, "LANG": true, "LANGUAGE": true, "LC_ALL": true,
		"LC_CTYPE": true, "LC_MESSAGES": true, "TERM": true, "COLORTERM": true, "TZ": true,
		"SYSTEMROOT": true, "WINDIR": true, "COMSPEC": true, "OS": true,
		"PROCESSOR_ARCHITECTURE": true, "NUMBER_OF_PROCESSORS": true,
		"HOME": true, "CM_CONFIG_DIR": true, "XDG_CONFIG_HOME": true, "XDG_DATA_HOME": true,
		"XDG_STATE_HOME": true, "XDG_CACHE_HOME": true, "XDG_RUNTIME_DIR": true,
		"TMPDIR": true, "TMP": true, "TEMP": true, "GIT_CONFIG_GLOBAL": true,
		"GIT_CONFIG_NOSYSTEM": true, "GIT_TERMINAL_PROMPT": true,
		"GIT_PAGER": true, "PAGER": true, "NO_COLOR": true, "CI": true,
		"NPM_CONFIG_YES": true, "NPM_CONFIG_USERCONFIG": true,
		strings.ToUpper(controlplane.ToolContextEnv): true,
	}
	if runtime.GOOS == "windows" {
		for _, name := range []string{"USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"} {
			allowed[name] = true
		}
	}
	for _, variable := range nativeToolchainVariables(agentRoot) {
		allowed[variable.name] = true
		if value, ok := values[variable.name]; ok && filepath.Clean(value) != variable.path {
			return fmt.Errorf("%w: native worker %s escapes its private cache", ErrNativeAgentLauncherUnavailable, variable.name)
		}
	}
	if grant != nil {
		for _, entry := range grant.entries {
			name, _, ok := strings.Cut(entry, "=")
			if !ok || name == "" {
				return fmt.Errorf("%w: invalid native environment approval", ErrNativeAgentLauncherUnavailable)
			}
			if protectedAgentEnvironmentName(name) && !allowed[strings.ToUpper(name)] {
				return fmt.Errorf("%w: native environment approval includes a reserved variable", ErrNativeAgentLauncherUnavailable)
			}
			allowed[strings.ToUpper(name)] = true
		}
	}
	for key := range values {
		if !allowed[key] {
			return fmt.Errorf("%w: native worker environment includes a non-allowlisted variable", ErrNativeAgentLauncherUnavailable)
		}
	}
	if config, ok := values["NPM_CONFIG_USERCONFIG"]; ok && filepath.Clean(config) != filepath.Join(home, ".npmrc") {
		return fmt.Errorf("%w: native worker npm config escapes its private HOME", ErrNativeAgentLauncherUnavailable)
	}
	if runtime.GOOS == "windows" {
		expected := map[string]string{
			"HOMEDRIVE": filepath.VolumeName(home),
			"HOMEPATH":  strings.TrimPrefix(home, filepath.VolumeName(home)),
		}
		for key, want := range expected {
			if got, ok := values[key]; ok && got != want {
				return fmt.Errorf("%w: native worker %s escapes its private HOME", ErrNativeAgentLauncherUnavailable, key)
			}
		}
	}
	if value, ok := values[strings.ToUpper(controlplane.ToolContextEnv)]; ok && value != "1" {
		return fmt.Errorf("%w: native worker tool context was altered", ErrNativeAgentLauncherUnavailable)
	}
	if entries, ok := values["PATH"]; ok {
		paths := filepath.SplitList(entries)
		if len(filterAgentExecutablePath(paths)) != len(paths) {
			return fmt.Errorf("%w: native worker executable PATH is not private-safe", ErrNativeAgentLauncherUnavailable)
		}
	}
	if values["GIT_CONFIG_NOSYSTEM"] != "1" || values["GIT_TERMINAL_PROMPT"] != "0" {
		return fmt.Errorf("%w: native worker Git policy is not enforced", ErrNativeAgentLauncherUnavailable)
	}
	return nil
}
