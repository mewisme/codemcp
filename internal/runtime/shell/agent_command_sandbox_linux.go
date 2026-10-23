//go:build linux

package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"

	"go.mewis.me/codemcp/internal/configformat"
)

type linuxAgentCommandSandbox struct{}

func platformAgentCommandSandbox() AgentCommandSandbox {
	return linuxAgentCommandSandbox{}
}

func (linuxAgentCommandSandbox) Prepare(ctx context.Context, request AgentProcessRequest, original *exec.Cmd) (*exec.Cmd, func(), error) {
	if request.Identity.key() == "" || request.WorkspaceID == "" || original == nil || original.Path == "" {
		return nil, nil, fmt.Errorf("%w: invalid managed command identity or executable", ErrAgentShellIsolationUnavailable)
	}
	bwrap, err := trustedBubblewrap()
	if err != nil {
		return nil, nil, err
	}
	root, cwd, err := sandboxWorkspacePaths(request.WorkspaceRoot, request.CWD)
	if err != nil {
		return nil, nil, err
	}
	directories, executables, err := discoverSandboxExecutablePaths(original.Env, root)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: discover available host commands: %v", ErrAgentShellIsolationUnavailable, err)
	}
	executables = prioritizeSandboxCommandExecutables(executables, original.Args)
	if err := validateSandboxExecutable(original.Path, root); err != nil {
		// Configured shell providers may live outside the system roots and
		// effective PATH; mount only their verified executable file.
		if sandboxForbiddenExecutablePath(original.Path) || !filepath.IsAbs(original.Path) {
			return nil, nil, err
		}
		executables = append([]string{original.Path}, executables...)
	}
	leaseDirectory, err := sandboxExecutionLeaseDirectory(root)
	if err != nil {
		return nil, nil, err
	}
	scratch, err := os.MkdirTemp("/tmp", "codemcp-shell-")
	if err != nil {
		return nil, nil, fmt.Errorf("%w: create isolated scratch: %v", ErrAgentShellIsolationUnavailable, err)
	}
	cleanup := func() { _ = os.RemoveAll(scratch) }
	if sandboxPathWithin(root, scratch) || sandboxPathWithin(scratch, root) {
		cleanup()
		return nil, nil, fmt.Errorf("%w: scratch overlaps writable workspace", ErrAgentShellIsolationUnavailable)
	}
	for _, name := range []string{"home", "home/.cm", "home/.config", "home/.cache", "home/.local", "go", "go/pkg", "go/pkg/mod", "cache"} {
		if err := os.MkdirAll(filepath.Join(scratch, name), 0700); err != nil {
			cleanup()
			return nil, nil, fmt.Errorf("%w: initialize scratch: %v", ErrAgentShellIsolationUnavailable, err)
		}
	}
	args := []string{"--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--tmpfs", "/", "--proc", "/proc", "--dev", "/dev"}
	for _, mount := range []string{"/usr", "/bin", "/sbin", "/lib", "/lib64"} {
		args, err = sandboxSystemMount(args, mount)
		if err != nil {
			cleanup()
			return nil, nil, err
		}
	}
	for _, name := range []string{"/etc/alternatives", "/etc/ssl/certs", "/etc/ca-certificates", "/etc/ld.so.cache", "/etc/localtime", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf"} {
		if info, statErr := os.Stat(name); statErr == nil && (info.IsDir() || info.Mode().IsRegular()) {
			args = append(args, "--ro-bind", name, name)
		} else if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			cleanup()
			return nil, nil, fmt.Errorf("%w: check toolchain dependency: %v", ErrAgentShellIsolationUnavailable, statErr)
		}
	}
	args = append(args, "--bind", scratch, "/tmp", "--bind", root, root, "--tmpfs", leaseDirectory)
	args, err = appendSandboxGoModuleCacheMount(args, root)
	if err != nil {
		cleanup()
		return nil, nil, err
	}
	args, err = appendSandboxExecutableMountsRequired(args, executables, root, original.Path)
	if err != nil {
		cleanup()
		return nil, nil, err
	}
	args = append(args, "--chdir", cwd)
	// Bubblewrap inherits the supplied launcher environment. Never put
	// environment values in --setenv argv (visible through process listings).
	childEnv := sandboxCommandEnvironment(original.Env, root, directories...)
	if len(original.Args) > 0 && original.Args[0] != "" && original.Args[0] != original.Path {
		args = append(args, "--argv0", original.Args[0])
	}
	args = append(args, "--", original.Path)
	if len(original.Args) > 1 {
		args = append(args, original.Args[1:]...)
	}
	transportedArgs, manifest, err := prepareBubblewrapArguments(args, scratch)
	if err != nil {
		cleanup()
		return nil, nil, fmt.Errorf("%w: prepare Bubblewrap argument transport: %v", ErrAgentShellIsolationUnavailable, err)
	}
	if manifest != nil {
		previousCleanup := cleanup
		cleanup = func() {
			_ = manifest.Close()
			previousCleanup()
		}
	}
	cmd := exec.CommandContext(ctx, bwrap, transportedArgs...)
	if manifest != nil {
		cmd.ExtraFiles = []*os.File{manifest}
	}
	cmd.Dir = "/"
	cmd.Env = childEnv
	cmd.Stdin = original.Stdin
	return cmd, cleanup, nil
}

func sandboxExecutionLeaseDirectory(workspaceRoot string) (string, error) {
	state := filepath.Join(workspaceRoot, ".cm")
	if err := os.Mkdir(state, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", fmt.Errorf("%w: prepare trusted workspace state root: %v", ErrAgentShellIsolationUnavailable, err)
	}
	info, err := os.Lstat(state)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("%w: trusted workspace state root is unavailable", ErrAgentShellIsolationUnavailable)
	}
	directory := filepath.Join(state, "plan-execution-leases")
	if err := os.Mkdir(directory, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", fmt.Errorf("%w: prepare protected execution lease mount: %v", ErrAgentShellIsolationUnavailable, err)
	}
	info, err = os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("%w: execution lease mount is not a trusted directory", ErrAgentShellIsolationUnavailable)
	}
	return directory, nil
}

func trustedBubblewrap() (string, error) {
	for _, candidate := range []string{"/usr/bin/bwrap", "/bin/bwrap"} {
		path, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 || info.Mode().Perm()&0022 != 0 {
			continue
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if ok && trustedBubblewrapOwner(stat.Uid) && sandboxPathWithin("/usr", path) {
			return path, nil
		}
	}
	return "", fmt.Errorf("%w: trusted bubblewrap executable is not installed", ErrAgentShellIsolationUnavailable)
}

func trustedBubblewrapOwner(uid uint32) bool {
	if uid == 0 {
		return true
	}
	if uid != 65534 {
		return false
	}
	data, err := os.ReadFile("/proc/self/uid_map")
	if err != nil {
		return false
	}
	fields := strings.Fields(string(data))
	return len(fields) == 3 && fields[2] == "1" && (fields[0] != "0" || fields[1] != "0")
}

func sandboxWorkspacePaths(workspaceRoot, workingDirectory string) (string, string, error) {
	root, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil || !filepath.IsAbs(root) {
		return "", "", fmt.Errorf("%w: resolve workspace root: %v", ErrAgentShellIsolationUnavailable, err)
	}
	cwd, err := filepath.EvalSymlinks(workingDirectory)
	if err != nil || !sandboxPathWithin(root, cwd) {
		return "", "", fmt.Errorf("%w: working directory must remain inside the workspace", ErrAgentShellIsolationUnavailable)
	}
	for _, system := range []string{"/", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/etc", "/proc", "/dev", "/tmp", "/var", "/run"} {
		if sandboxPathWithin(root, system) {
			return "", "", fmt.Errorf("%w: workspace overlaps sandbox system mount", ErrAgentShellIsolationUnavailable)
		}
	}
	protected := []string{configformat.RootPath()}
	if home, err := os.UserHomeDir(); err == nil {
		protected = append(protected, filepath.Join(home, ".cm"), filepath.Join(home, ".config", "cm"), filepath.Join(home, ".ssh"))
	}
	if current, err := user.Current(); err == nil && current.HomeDir != "" {
		protected = append(protected, filepath.Join(current.HomeDir, ".cm"), filepath.Join(current.HomeDir, ".config", "cm"), filepath.Join(current.HomeDir, ".ssh"))
	}
	for _, name := range protected {
		if !filepath.IsAbs(name) {
			return "", "", fmt.Errorf("%w: protected config root is not absolute", ErrAgentShellIsolationUnavailable)
		}
		if resolved, err := filepath.EvalSymlinks(name); err == nil {
			name = resolved
		}
		if sandboxPathWithin(root, name) {
			return "", "", fmt.Errorf("%w: workspace contains protected host configuration", ErrAgentShellIsolationUnavailable)
		}
	}
	parts := strings.Split(strings.TrimPrefix(filepath.ToSlash(root), "/mnt/"), "/")
	if strings.HasPrefix(root, "/mnt/") && len(parts[0]) == 1 && parts[0][0] >= 'a' && parts[0][0] <= 'z' {
		if len(parts) < 3 || strings.EqualFold(parts[1], "windows") || len(parts) <= 3 && strings.EqualFold(parts[1], "users") {
			return "", "", fmt.Errorf("%w: Windows host drive root or user profile is not a writable workspace", ErrAgentShellIsolationUnavailable)
		}
	}
	return root, cwd, nil
}

func sandboxPathWithin(root, value string) bool {
	if !filepath.IsAbs(root) || !filepath.IsAbs(value) {
		return false
	}
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(value))
	return err == nil && (rel == "." || rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func validateSandboxExecutable(executable, root string) error {
	path, err := filepath.EvalSymlinks(executable)
	if err != nil {
		return fmt.Errorf("%w: resolve shell executable: %v", ErrAgentShellIsolationUnavailable, err)
	}
	for _, mount := range []string{root, "/usr", "/bin", "/sbin", "/lib", "/lib64"} {
		if sandboxPathWithin(mount, path) {
			return nil
		}
	}
	return fmt.Errorf("%w: executable is outside mounted toolchains and workspace", ErrAgentShellIsolationUnavailable)
}

func sandboxSystemMount(args []string, path string) ([]string, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return args, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%w: inspect system mount: %v", ErrAgentShellIsolationUnavailable, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(path)
		if err != nil || !(strings.HasPrefix(target, "usr/") || strings.HasPrefix(target, "/usr/")) {
			return nil, fmt.Errorf("%w: unsupported toolchain link %s", ErrAgentShellIsolationUnavailable, path)
		}
		return append(args, "--symlink", target, path), nil
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: system mount %s is not a directory", ErrAgentShellIsolationUnavailable, path)
	}
	return append(args, "--ro-bind", path, path), nil
}

func sandboxCommandEnvironment(inherited []string, root string, discoveredDirectories ...string) []string {
	path := []string{}
	allowed := make(map[string]bool, len(discoveredDirectories))
	for _, dir := range discoveredDirectories {
		allowed[dir] = true
	}
	for _, entry := range inherited {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || name != "PATH" {
			continue
		}
		for _, candidate := range filepath.SplitList(value) {
			if !filepath.IsAbs(candidate) {
				continue
			}
			resolved, err := filepath.EvalSymlinks(candidate)
			if err != nil {
				continue
			}
			if sandboxPathWithin(root, resolved) || sandboxPreMountedExecutable(resolved) || allowed[resolved] {
				path = append(path, resolved)
			}
		}
	}
	path = mergeExecutablePath(path, []string{"/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"})
	return []string{
		"HOME=/tmp/home", "USER=agent", "LOGNAME=agent", "TMPDIR=/tmp", "PATH=" + strings.Join(mergeExecutablePath(path), string(os.PathListSeparator)),
		"CM_CONFIG_DIR=/tmp/home/.cm", "XDG_CONFIG_HOME=/tmp/home/.config", "XDG_CACHE_HOME=/tmp/home/.cache", "XDG_DATA_HOME=/tmp/home/.local",
		"GOPATH=/tmp/go", "GOMODCACHE=/tmp/go/pkg/mod", "GOCACHE=/tmp/cache", "GOPROXY=off", "GOSUMDB=off", "GOTELEMETRY=off",
		"CI=true", "PAGER=cat", "GIT_PAGER=cat", "NO_COLOR=1", "LANG=C", "TERM=dumb",
	}
}
