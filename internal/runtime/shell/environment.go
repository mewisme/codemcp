package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/controlplane"
)

type environmentValue struct {
	name  string
	value string
}

type shellExecutionEnvironment struct {
	values      []string
	agentRoot   string
	nativeGrant *nativeEnvironmentGrant
}

var ErrAgentEnvironmentUnavailable = errors.New("managed agent shell environment unavailable")

var agentEnvironmentRoots = struct {
	sync.Mutex
	roots        map[string]string
	closed       map[string]struct{}
	native       map[string]bool
	reservations map[string]nativeEnvironmentReservation
}{roots: make(map[string]string), closed: make(map[string]struct{}), native: make(map[string]bool)}

func shellEnvironment(ctx context.Context, shellPath []string) []string {
	result, err := shellEnvironmentForExecution(ctx, shellPath)
	if err != nil {
		panic(err)
	}
	if result.agentRoot != "" {
		panic("managed agent shell requires OS isolation before execution")
	}
	return result.values
}

func shellEnvironmentForExecution(ctx context.Context, shellPath []string) (shellExecutionEnvironment, error) {
	return buildShellExecutionEnvironment(ctx, shellPath, nil)
}

func shellEnvironmentForExecutionWithPolicy(ctx context.Context, shellPath []string, policy AgentSandboxEnvironmentPolicy) (shellExecutionEnvironment, error) {
	snapshot := AgentSandboxEnvironmentPolicy{
		Inherit:     policy.Inherit,
		Names:       append([]string(nil), policy.Names...),
		Unset:       append([]string(nil), policy.Unset...),
		PathPrepend: append([]string(nil), policy.PathPrepend...),
		PathAppend:  append([]string(nil), policy.PathAppend...),
		Set:         make(map[string]string, len(policy.Set)),
	}
	for name, value := range policy.Set {
		snapshot.Set[name] = value
	}
	return buildShellExecutionEnvironment(ctx, shellPath, &snapshot)
}

func buildShellExecutionEnvironment(ctx context.Context, shellPath []string, policy *AgentSandboxEnvironmentPolicy) (shellExecutionEnvironment, error) {
	if policy != nil {
		if err := policy.Validate(); err != nil {
			return shellExecutionEnvironment{}, err
		}
	}
	host := parentEnvironment()
	values := map[string]environmentValue{}
	result := shellExecutionEnvironment{}
	identity, agent := AgentIdentityFromContext(ctx)
	if policy != nil && policy.Inherit != "" {
		inheritShellEnvironment(values, host, policy.Effective())
	} else if agent {
		for _, name := range agentDefaultInheritedEnvironment {
			if entry, ok := lookupShellEnvironment(host, name); ok {
				setShellEnvironment(values, entry.name, entry.value)
			}
		}
	} else {
		inheritShellEnvironment(values, host, AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll})
	}
	for _, name := range []string{controlplane.ToolContextEnv, controlplane.ControlApprovalEnv, configformat.EnvConfigDir} {
		deleteShellEnvironment(values, name)
	}
	if agent {
		for name, entry := range values {
			if protectedAgentEnvironmentName(entry.name) {
				delete(values, name)
			}
		}
		root, err := ensureAgentEnvironmentRootForContext(ctx, identity)
		if err != nil {
			return shellExecutionEnvironment{}, fmt.Errorf("%w: %v", ErrAgentEnvironmentUnavailable, err)
		}
		result.agentRoot = root
		for _, variable := range nativeToolchainVariables(root) {
			deleteShellEnvironment(values, variable.name)
		}
		home := filepath.Join(root, "home")
		setShellEnvironment(values, "HOME", home)
		setShellEnvironment(values, configformat.EnvConfigDir, filepath.Join(home, ".cm"))
		setShellEnvironment(values, "XDG_CONFIG_HOME", filepath.Join(home, ".config"))
		setShellEnvironment(values, "XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
		setShellEnvironment(values, "XDG_STATE_HOME", filepath.Join(home, ".local", "state"))
		setShellEnvironment(values, "XDG_CACHE_HOME", filepath.Join(home, ".cache"))
		setShellEnvironment(values, "XDG_RUNTIME_DIR", filepath.Join(root, "run"))
		setShellEnvironment(values, "TMPDIR", filepath.Join(root, "tmp"))
		setShellEnvironment(values, "TMP", filepath.Join(root, "tmp"))
		setShellEnvironment(values, "TEMP", filepath.Join(root, "tmp"))
		setShellEnvironment(values, "GIT_CONFIG_GLOBAL", filepath.Join(home, ".config", "git", "config"))
		setShellEnvironment(values, "GIT_CONFIG_NOSYSTEM", "1")
		setShellEnvironment(values, "GIT_TERMINAL_PROMPT", "0")
		setShellEnvironment(values, "NPM_CONFIG_USERCONFIG", filepath.Join(home, ".npmrc"))
		if runtime.GOOS == "windows" {
			setShellEnvironment(values, "USERPROFILE", home)
			setShellEnvironment(values, "HOMEDRIVE", filepath.VolumeName(home))
			setShellEnvironment(values, "HOMEPATH", strings.TrimPrefix(home, filepath.VolumeName(home)))
			setShellEnvironment(values, "APPDATA", filepath.Join(home, "AppData", "Roaming"))
			setShellEnvironment(values, "LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
		}
	} else {
		setShellEnvironment(values, configformat.EnvConfigDir, configformat.RootPath())
	}
	for name, value := range map[string]string{
		"CI": "true", "PAGER": "cat", "GIT_PAGER": "cat", "NO_COLOR": "1", "npm_config_yes": "true",
	} {
		setShellEnvironment(values, name, value)
	}
	if policy != nil {
		applyShellEnvironmentChanges(values, host, *policy)
	}
	var current []string
	if entry, ok := lookupShellEnvironment(values, "PATH"); ok {
		current = filepath.SplitList(entry.value)
	}
	if agent {
		shellPath = filterAgentExecutablePath(shellPath)
		current = filterAgentExecutablePath(current)
	}
	var prepend, appendPaths []string
	if policy != nil {
		prepend = expandShellPathEntries(host, policy.PathPrepend)
		appendPaths = expandShellPathEntries(host, policy.PathAppend)
		if agent {
			prepend = filterAgentExecutablePath(prepend)
			appendPaths = filterAgentExecutablePath(appendPaths)
		}
	}
	pathUnset := policy != nil && shellEnvironmentNameUnset(policy.Unset, "PATH")
	keepAgentPath := agent && !pathUnset
	if !pathUnset && (len(shellPath) > 0 || len(prepend) > 0 || len(appendPaths) > 0 || keepAgentPath) {
		setShellEnvironment(values, "PATH", strings.Join(mergeExecutablePath(shellPath, prepend, current, appendPaths), string(os.PathListSeparator)))
	}
	setShellEnvironment(values, controlplane.ToolContextEnv, "1")
	if !agent {
		if granted, ok := controlguard.ApprovalFromContext(ctx); ok {
			setShellEnvironment(values, controlplane.ControlApprovalEnv, granted.Capability)
		}
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		left, right := strings.ToUpper(keys[i]), strings.ToUpper(keys[j])
		if left == right {
			return keys[i] < keys[j]
		}
		return left < right
	})
	result.values = make([]string, 0, len(keys))
	for _, key := range keys {
		entry := values[key]
		result.values = append(result.values, entry.name+"="+entry.value)
	}
	if agent && policy != nil {
		result.nativeGrant = &nativeEnvironmentGrant{entries: append([]string(nil), result.values...)}
	}
	return result, nil
}

var agentDefaultInheritedEnvironment = []string{
	"PATH", "PATHEXT", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TERM", "COLORTERM", "TZ",
	"SYSTEMROOT", "WINDIR", "COMSPEC", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
}

func inheritShellEnvironment(values, host map[string]environmentValue, policy AgentSandboxEnvironmentPolicy) {
	switch policy.Inherit {
	case AgentEnvironmentInheritAll:
		for _, entry := range host {
			if !protectedShellEnvironment(entry.name) {
				setShellEnvironment(values, entry.name, entry.value)
			}
		}
	case AgentEnvironmentInheritSelected:
		for _, name := range policy.Names {
			if entry, ok := lookupShellEnvironment(host, name); ok && !protectedShellEnvironment(name) {
				setShellEnvironment(values, entry.name, entry.value)
			}
		}
	}
}

func applyShellEnvironmentChanges(values, host map[string]environmentValue, policy AgentSandboxEnvironmentPolicy) {
	keys := make([]string, 0, len(policy.Set))
	for name := range policy.Set {
		keys = append(keys, name)
	}
	sort.Strings(keys)
	for _, name := range keys {
		setShellEnvironment(values, name, expandHostShellReferences(policy.Set[name], host))
	}
	for _, name := range policy.Unset {
		deleteShellEnvironment(values, name)
	}
}

func expandShellPathEntries(host map[string]environmentValue, entries []string) []string {
	var paths []string
	for _, entry := range entries {
		paths = append(paths, filepath.SplitList(expandHostShellReferences(entry, host))...)
	}
	return paths
}

func shellEnvironmentNameUnset(names []string, target string) bool {
	for _, name := range names {
		if normalizeShellEnvironmentName(name, runtime.GOOS == "windows") == normalizeShellEnvironmentName(target, runtime.GOOS == "windows") {
			return true
		}
	}
	return false
}

func expandHostShellReferences(value string, host map[string]environmentValue) string {
	return shellHostReferencePattern.ReplaceAllStringFunc(value, func(reference string) string {
		name := reference[2 : len(reference)-1]
		if protectedShellEnvironment(name) {
			return ""
		}
		if entry, ok := lookupShellEnvironment(host, name); ok {
			return entry.value
		}
		return ""
	})
}

func ensureAgentEnvironmentRoot(identity AgentIdentity) (string, error) {
	return ensureAgentEnvironmentRootForContext(context.Background(), identity)
}

func ensureAgentEnvironmentRootForContext(ctx context.Context, identity AgentIdentity) (string, error) {
	key := identity.key()
	if key == "" {
		return "", errors.New("invalid agent identity")
	}
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	if _, closed := agentEnvironmentRoots.closed[key]; closed {
		return "", ErrAgentResourcesClosed
	}
	if reservation, exists := agentEnvironmentRoots.reservations[key]; exists && !reservationEnvironmentAllowed(ctx, key, reservation) {
		return "", ErrAgentEnvironmentUnavailable
	}
	if root := agentEnvironmentRoots.roots[key]; root != "" {
		if agentEnvironmentRoots.native[key] {
			info, err := os.Lstat(root)
			if err != nil {
				return "", err
			}
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return "", ErrAgentEnvironmentUnavailable
			}
		} else if reservation, ok := agentEnvironmentRoots.reservations[key]; ok {
			if err := reservation.reservation.Validate(context.Background()); err != nil {
				return "", err
			}
		} else {
			if err := validateAgentEnvironmentRoot(root); err != nil {
				return "", err
			}
		}
		return root, nil
	}
	root, err := os.MkdirTemp("", "cm-agent-env-")
	if err != nil {
		return "", err
	}
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		_ = os.RemoveAll(root)
		return "", err
	}
	home, _ := os.UserHomeDir()
	protected := []string{configformat.RootPath()}
	if home != "" {
		protected = append(protected, filepath.Join(home, ".cm"), filepath.Join(home, ".config", "cm"))
	}
	for _, forbidden := range protected {
		if pathWithinRoot(resolvedRoot, forbidden) {
			_ = os.RemoveAll(root)
			return "", errors.New("agent environment root overlaps operator configuration")
		}
	}
	for _, subdir := range []string{
		"home", "home/.cm", "home/.config", "home/.local/share", "home/.local/state", "home/.cache", "run", "tmp",
		"home/AppData/Roaming", "home/AppData/Local",
	} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(subdir)), 0700); err != nil {
			_ = os.RemoveAll(root)
			return "", err
		}
	}
	if err := validateAgentEnvironmentRoot(root); err != nil {
		_ = os.RemoveAll(root)
		return "", err
	}
	agentEnvironmentRoots.roots[key] = root
	return root, nil
}

func validateAgentEnvironmentRoot(root string) error {
	for _, subdir := range []string{
		"", "home", "home/.cm", "home/.config", "home/.local", "home/.local/share", "home/.local/state",
		"home/.cache", "run", "tmp", "home/AppData", "home/AppData/Roaming", "home/AppData/Local",
	} {
		path := filepath.Join(root, filepath.FromSlash(subdir))
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
			return fmt.Errorf("agent environment directory is not private: %s", path)
		}
	}
	return nil
}

func fenceAgentEnvironmentRoot(identity AgentIdentity) error {
	key := identity.key()
	if key == "" {
		return errors.New("invalid agent identity")
	}
	agentEnvironmentRoots.Lock()
	agentEnvironmentRoots.closed[key] = struct{}{}
	agentEnvironmentRoots.Unlock()
	return nil
}

func CleanupAgentShellEnvironment(identity AgentIdentity) error {
	key := identity.key()
	if key == "" {
		return errors.New("invalid agent identity")
	}
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	agentEnvironmentRoots.closed[key] = struct{}{}
	if current, ok := agentEnvironmentRoots.reservations[key]; ok && !agentEnvironmentRoots.native[key] {
		discarded, err := current.reservation.Discard(context.Background())
		if err != nil {
			return err
		}
		if !discarded {
			return ErrNativeAgentLauncherUnavailable
		}
		delete(agentEnvironmentRoots.reservations, key)
		delete(agentEnvironmentRoots.roots, key)
		return nil
	}
	if agentEnvironmentRoots.native[key] {
		return errors.New("native agent root is owned by the protected broker; operator cleanup is forbidden")
	}
	root := agentEnvironmentRoots.roots[key]
	if root == "" {
		return nil
	}
	if err := os.RemoveAll(root); err != nil {
		return fmt.Errorf("remove managed agent private state: %w", err)
	}
	delete(agentEnvironmentRoots.roots, key)
	return nil
}

func MarkNativeAgentRoot(identity AgentIdentity, root string) error {
	key := identity.key()
	if key == "" || root == "" {
		return errors.New("invalid native agent root identity")
	}
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	if _, closed := agentEnvironmentRoots.closed[key]; closed {
		return ErrAgentResourcesClosed
	}
	if current := agentEnvironmentRoots.roots[key]; current == "" || filepath.Clean(current) != filepath.Clean(root) {
		return errors.New("native agent root does not match its reserved private environment")
	}
	if reservation, ok := agentEnvironmentRoots.reservations[key]; ok {
		if err := reservation.reservation.Validate(context.Background()); err != nil {
			return err
		}
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("native agent root was replaced before protected broker admission")
	}
	agentEnvironmentRoots.native[key] = true
	return nil
}

func ConfirmReleasedNativeAgentRoot(identity AgentIdentity, root string) error {
	key := identity.key()
	if key == "" || root == "" {
		return errors.New("invalid native agent resource identity")
	}
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	current := agentEnvironmentRoots.roots[key]
	if current == "" || filepath.Clean(current) != filepath.Clean(root) {
		return errors.New("native agent resource root changed during broker cleanup")
	}
	if _, err := os.Lstat(current); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			return errors.New("broker reported native worker cleanup while the root still exists")
		}
		return fmt.Errorf("verify native worker cleanup: %w", err)
	}
	agentEnvironmentRoots.closed[key] = struct{}{}
	delete(agentEnvironmentRoots.roots, key)
	delete(agentEnvironmentRoots.native, key)
	delete(agentEnvironmentRoots.reservations, key)
	return nil
}

func filterAgentExecutablePath(paths []string) []string {
	home, _ := os.UserHomeDir()
	protected := []string{configformat.RootPath()}
	if home != "" {
		protected = append(protected, filepath.Join(home, ".cm"), filepath.Join(home, ".config", "cm"))
	}
	filtered := make([]string, 0, len(paths))
	for _, candidate := range paths {
		candidate = strings.TrimSpace(candidate)
		if !filepath.IsAbs(candidate) {
			continue
		}
		clean := filepath.Clean(candidate)
		resolved, err := filepath.EvalSymlinks(clean)
		if err != nil {
			resolved = clean
		}
		allowed := true
		for _, root := range protected {
			if root != "" && (pathWithinRoot(clean, root) || pathWithinRoot(resolved, root)) {
				allowed = false
				break
			}
		}
		if allowed {
			filtered = append(filtered, clean)
		}
	}
	return filtered
}

func pathWithinRoot(path, root string) bool {
	if !filepath.IsAbs(root) {
		return false
	}
	relative, err := filepath.Rel(filepath.Clean(root), path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator))
}

func mergeExecutablePath(groups ...[]string) []string {
	seen := map[string]bool{}
	result := []string{}
	for _, group := range groups {
		for _, value := range group {
			value = strings.TrimSpace(value)
			if value == "" || !filepath.IsAbs(value) {
				continue
			}
			value = filepath.Clean(value)
			key := value
			if runtime.GOOS == "windows" {
				key = strings.ToLower(key)
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			result = append(result, value)
		}
	}
	return result
}

func parentEnvironment() map[string]environmentValue {
	values := map[string]environmentValue{}
	for _, entry := range os.Environ() {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || name == "" {
			continue
		}
		setShellEnvironment(values, name, value)
	}
	return values
}

func setShellEnvironment(values map[string]environmentValue, name, value string) {
	values[normalizeShellEnvironmentName(name, runtime.GOOS == "windows")] = environmentValue{name: name, value: value}
}

func lookupShellEnvironment(values map[string]environmentValue, name string) (environmentValue, bool) {
	return lookupShellEnvironmentForPlatform(values, name, runtime.GOOS == "windows")
}

func lookupShellEnvironmentForPlatform(values map[string]environmentValue, name string, windows bool) (environmentValue, bool) {
	entry, ok := values[normalizeShellEnvironmentName(name, windows)]
	return entry, ok
}

func deleteShellEnvironment(values map[string]environmentValue, name string) {
	delete(values, normalizeShellEnvironmentName(name, runtime.GOOS == "windows"))
}

func normalizeShellEnvironmentName(name string, windows bool) string {
	if windows {
		return strings.ToUpper(name)
	}
	return name
}

func protectedShellEnvironment(name string) bool {
	if strings.HasPrefix(strings.ToUpper(name), "CM_") || strings.HasPrefix(strings.ToUpper(name), "CODEMCP_") {
		return true
	}
	switch strings.ToUpper(name) {
	case strings.ToUpper(controlplane.ToolContextEnv), strings.ToUpper(controlplane.ControlApprovalEnv), strings.ToUpper(configformat.EnvConfigDir):
		return true
	default:
		return false
	}
}
