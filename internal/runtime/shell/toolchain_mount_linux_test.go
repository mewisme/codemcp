//go:build linux

package shell

import (
	"debug/elf"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func sandboxTestExecutable(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
}

func sandboxTestMountContains(args []string, operation string, values ...string) bool {
	segment := append([]string{operation}, values...)
	for i := 0; i+len(segment) <= len(args); i++ {
		if slices.Equal(args[i:i+len(segment)], segment) {
			return true
		}
	}
	return false
}

func TestAppendSandboxExecutableMountsAbsoluteShebangClosure(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	tool := filepath.Join(bin, "tool")
	interpreter := filepath.Join(bin, "runtime")
	alias := filepath.Join(bin, "interpreter")
	sandboxTestExecutable(t, tool, "#!"+alias+"\nexit 0\n")
	sandboxTestExecutable(t, interpreter, "#!/bin/sh\nexit 0\n")
	if err := os.Symlink("runtime", alias); err != nil {
		t.Fatal(err)
	}
	args, err := appendSandboxExecutableMounts(nil, []string{tool}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{tool, interpreter} {
		if !sandboxTestMountContains(args, "--ro-bind", file, file) {
			t.Errorf("missing required executable %q: %q", file, args)
		}
	}
	if !sandboxTestMountContains(args, "--symlink", interpreter, alias) {
		t.Errorf("missing interpreter alias: %q", args)
	}
	if sandboxTestMountContains(args, "--ro-bind", root, root) {
		t.Errorf("bound host directory instead of executable files: %q", args)
	}
}

func TestAppendSandboxExecutableMountsEnvShebangClosure(t *testing.T) {
	for _, shebang := range []string{"#!/usr/bin/env python3", "#!/usr/bin/env -S python3 -I", "#!/bin/env python3"} {
		t.Run(strings.TrimPrefix(shebang, "#!"), func(t *testing.T) {
			root, workspace := t.TempDir(), t.TempDir()
			bin := filepath.Join(root, "bin")
			script := filepath.Join(bin, "script")
			interpreter := filepath.Join(bin, "python3")
			sandboxTestExecutable(t, script, shebang+"\nprint('ok')\n")
			sandboxTestExecutable(t, interpreter, "#!/bin/sh\nexit 0\n")
			args, err := appendSandboxExecutableMounts(nil, []string{script, interpreter}, workspace)
			if err != nil {
				t.Fatal(err)
			}
			if !sandboxTestMountContains(args, "--ro-bind", interpreter, interpreter) {
				t.Fatalf("env interpreter not mounted: %q", args)
			}
		})
	}
}

func TestAppendSandboxExecutableMountsEnvKnownInterpreterAlias(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	script, interpreter, alias := filepath.Join(bin, "script"), filepath.Join(bin, "node-runtime"), filepath.Join(bin, "node")
	sandboxTestExecutable(t, script, "#!/usr/bin/env node\n")
	sandboxTestExecutable(t, interpreter, "#!/bin/sh\n")
	if err := os.Symlink("node-runtime", alias); err != nil {
		t.Fatal(err)
	}
	args, err := appendSandboxExecutableMounts(nil, []string{script, alias}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", interpreter, interpreter) ||
		!sandboxTestMountContains(args, "--symlink", interpreter, alias) {
		t.Fatalf("env executable alias closure is incomplete: %q", args)
	}
}

func TestAppendSandboxExecutableMountsArbitraryEnvInterpreter(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	tool, interpreter := filepath.Join(bin, "fixture-unknown-language-tool"), filepath.Join(bin, "fixture-unknown-language-runtime")
	sandboxTestExecutable(t, tool, "#!/usr/bin/env fixture-unknown-language-runtime\n")
	sandboxTestExecutable(t, interpreter, "#!/bin/sh\nexit 0\n")
	args, err := appendSandboxExecutableMounts(nil, []string{tool, interpreter}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", interpreter, interpreter) ||
		!sandboxTestMountContains(args, "--ro-bind", tool, tool) {
		t.Fatalf("arbitrary env interpreter closure omitted: %q", args)
	}
}

func TestSandboxExecutableInterpreterReadsELFLoader(t *testing.T) {
	const executable = "/bin/sh"
	image, err := elf.Open(executable)
	if err != nil {
		t.Skipf("system shell is not ELF: %v", err)
	}
	defer image.Close()
	var want string
	for _, program := range image.Progs {
		if program.Type == elf.PT_INTERP {
			data := make([]byte, program.Filesz)
			if _, err := program.ReadAt(data, 0); err != nil {
				t.Fatal(err)
			}
			want = strings.TrimSuffix(string(data), "\x00")
			break
		}
	}
	if want == "" {
		t.Skip("system shell is statically linked")
	}
	info, err := os.Stat(executable)
	if err != nil {
		t.Fatal(err)
	}
	got, name, err := sandboxShebangInterpreter(executable, info)
	if err != nil || got != want || name != "" {
		t.Fatalf("ELF PT_INTERP not resolved: got=%q env=%q want=%q error=%v", got, name, want, err)
	}
}

func TestAppendSandboxExecutableMountsRejectsInvalidEnvInterpreterName(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	tool := filepath.Join(root, "bin", "tool")
	sandboxTestExecutable(t, tool, "#!/usr/bin/env INVALID=VALUE\n")
	if _, err := appendSandboxExecutableMounts(nil, []string{tool}, workspace); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("malformed env interpreter unexpectedly accepted: %v", err)
	}
}

func TestAppendSandboxExecutableMountsRejectsMissingRequiredEnvInterpreter(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	script := filepath.Join(root, "bin", "required")
	sandboxTestExecutable(t, script, "#!/usr/bin/env cm-fixture-interpreter-not-installed-xyz\n")
	if _, err := appendSandboxExecutableMountsRequired(nil, []string{script}, workspace, script); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("missing required env interpreter must fail closed: %v", err)
	}
	provider := filepath.Join(root, "bin", "provider")
	sandboxTestExecutable(t, provider, "#!/bin/sh\n")
	args, err := appendSandboxExecutableMountsRequired(nil, []string{provider, script}, workspace, provider)
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", provider, provider) ||
		sandboxTestMountContains(args, "--ro-bind", script, script) {
		t.Fatalf("broken optional env-script must not block provider or be mounted: %q", args)
	}
}

func TestAppendSandboxExecutableMountsSkipsBrokenOptionalExecutable(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	broken := filepath.Join(root, "bin", "optional-broken")
	provider := filepath.Join(root, "bin", "selected-provider")
	sandboxTestExecutable(t, broken, "#!/missing/fixture-interpreter\n")
	sandboxTestExecutable(t, provider, "#!/bin/sh\nexit 0\n")
	files := []string{broken, provider}
	args, err := appendSandboxExecutableMountsRequired(nil, files, workspace, provider)
	if err != nil {
		t.Fatalf("optional invalid executable blocked provider: %v", err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", provider, provider) ||
		sandboxTestMountContains(args, "--ro-bind", broken, broken) {
		t.Fatalf("optional executable closure was mapped or required provider was lost: %q", args)
	}
	if _, err := appendSandboxExecutableMountsRequired(nil, files, workspace, broken); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("invalid required executable was not rejected: %v", err)
	}
}

func TestAppendSandboxExecutableMountsRejectsUnsafeShebangDependencies(t *testing.T) {
	for _, test := range []struct {
		name        string
		interpreter func(t *testing.T, root string) string
	}{
		{"missing", func(t *testing.T, root string) string { return filepath.Join(root, "missing") }},
		{"not-executable", func(t *testing.T, root string) string {
			path := filepath.Join(root, "read-only")
			sandboxTestExecutable(t, path, "#!/bin/sh\n")
			if err := os.Chmod(path, 0600); err != nil {
				t.Fatal(err)
			}
			return path
		}},
		{"directory", func(t *testing.T, root string) string {
			return root
		}},
		{"protected", func(t *testing.T, root string) string {
			path := filepath.Join(root, ".ssh", "credential")
			sandboxTestExecutable(t, path, "#!/bin/sh\n")
			return path
		}},
		{"protected-link", func(t *testing.T, root string) string {
			secret := filepath.Join(root, ".config", "private")
			sandboxTestExecutable(t, secret, "#!/bin/sh\n")
			alias := filepath.Join(root, "interpreter")
			if err := os.Symlink(secret, alias); err != nil {
				t.Fatal(err)
			}
			return alias
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			root, workspace := t.TempDir(), t.TempDir()
			interpreter := test.interpreter(t, root)
			script := filepath.Join(root, "bin", "script")
			sandboxTestExecutable(t, script, "#!"+interpreter+"\nexit 0\n")
			_, err := appendSandboxExecutableMounts(nil, []string{script}, workspace)
			if !errors.Is(err, ErrAgentShellIsolationUnavailable) {
				t.Fatalf("unsafe shebang must fail closed: %v", err)
			}
		})
	}
}

func TestAppendSandboxExecutableMountsRejectsInterpreterCyclesAndDeepChains(t *testing.T) {
	for _, chainSize := range []int{2, 7} {
		t.Run(fmt.Sprint(chainSize), func(t *testing.T) {
			root, workspace := t.TempDir(), t.TempDir()
			files := make([]string, chainSize)
			for i := range files {
				files[i] = filepath.Join(root, fmt.Sprintf("script-%d", i))
			}
			for i, file := range files {
				next := files[(i+1)%len(files)]
				if chainSize != 2 && i == len(files)-1 {
					next = "/bin/sh"
				} else if i == len(files)-1 {
					next = files[0]
				}
				sandboxTestExecutable(t, file, "#!"+next+"\n")
			}
			_, err := appendSandboxExecutableMounts(nil, []string{files[0]}, workspace)
			if !errors.Is(err, ErrAgentShellIsolationUnavailable) {
				t.Fatalf("cyclic or excessive shebang closure must fail: %v", err)
			}
		})
	}
}

func TestAppendSandboxExecutableMountsInterpreterBudgetIsAtomic(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	paths := make([]string, 255)
	for i := range paths {
		paths[i] = filepath.Join(root, "bin", fmt.Sprintf("tool-%03d", i))
		sandboxTestExecutable(t, paths[i], "#!/bin/sh\n")
	}
	interpreter := filepath.Join(root, "runtime", "interpreter")
	script := filepath.Join(root, "bin", "script")
	sandboxTestExecutable(t, interpreter, "#!/bin/sh\n")
	sandboxTestExecutable(t, script, "#!"+interpreter+"\n")
	paths = append(paths, script)
	args, err := appendSandboxExecutableMounts(nil, paths, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) > 2048 {
		t.Fatalf("mount budget exceeded: %d", len(args))
	}
	if sandboxTestMountContains(args, "--ro-bind", script, script) ||
		sandboxTestMountContains(args, "--ro-bind", interpreter, interpreter) {
		t.Fatalf("partial shebang closure escaped mapping budget: %q", args)
	}
}

func TestAppendSandboxExecutableMountsFilesAndAliases(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(bin, "tool")
	alias := filepath.Join(bin, "alias")
	if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("tool", alias); err != nil {
		t.Fatal(err)
	}
	args, err := appendSandboxExecutableMounts(nil, []string{alias, file}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"--dir", bin}, {"--ro-bind", file, file}, {"--symlink", file, alias}}
	for _, segment := range want {
		found := false
		for i := 0; i+len(segment) <= len(args); i++ {
			if slices.Equal(args[i:i+len(segment)], segment) {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("mount plan missing %q in %q", segment, args)
		}
	}
	for i := 0; i+2 < len(args); i++ {
		if args[i] == "--ro-bind" && args[i+1] == root {
			t.Fatalf("mount plan bound whole host directory: %q", args)
		}
	}
}

func TestAppendSandboxExecutableMountsRejectsProtectedPath(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	secretDir := filepath.Join(root, ".ssh")
	if err := os.MkdirAll(secretDir, 0700); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(secretDir, "private")
	if err := os.WriteFile(secret, []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxExecutableMounts(nil, []string{secret}, workspace); err == nil {
		t.Fatal("protected executable was mapped into sandbox")
	}
}

func TestAppendSandboxExecutableMountsLargeHostPathCannotBlockAllCommands(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(bin, "one-executable")
	if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 5000)
	for i := range paths {
		paths[i] = file
	}
	args, err := appendSandboxExecutableMounts(nil, paths, workspace)
	if err != nil {
		t.Fatalf("oversized duplicate PATH blocked managed shell: %v", err)
	}
	for i := 0; i+2 < len(args); i++ {
		if args[i] == "--ro-bind" && args[i+1] == file && args[i+2] == file {
			return
		}
	}
	t.Fatal("valid executable omitted from bounded mapping")
}

func TestAppendSandboxExecutableMountsStaysWithinBubblewrapArgumentBudget(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 1500)
	for i := range paths {
		file := filepath.Join(bin, fmt.Sprintf("test-%04d", i))
		if err := os.WriteFile(file, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			t.Fatal(err)
		}
		paths[i] = file
	}
	args, err := appendSandboxExecutableMounts(nil, paths, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) > 2048 {
		t.Fatalf("mount argv too large for Bubblewrap: %d", len(args))
	}
	if !slices.Contains(args, paths[0]) {
		t.Fatal("first executable omitted from bounded PATH")
	}
}

func TestAppendSandboxExecutableMountsRequiredProviderAfterOptionalBudget(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 0, 302)
	for i := 0; i < 300; i++ {
		path := filepath.Join(bin, fmt.Sprintf("optional-%03d", i))
		sandboxTestExecutable(t, path, "#!/bin/sh\nexit 0\n")
		paths = append(paths, path)
	}
	provider := filepath.Join(bin, "mandatory-shell")
	sandboxTestExecutable(t, provider, "#!/bin/sh\nprintf required\n")
	paths = append(paths, provider)
	args, err := appendSandboxExecutableMountsRequired(nil, paths, workspace, provider)
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", provider, provider) {
		t.Fatal("mandatory shell provider was skipped after optional mount budget")
	}
	if sandboxTestMountContains(args, "--ro-bind", paths[299], paths[299]) {
		t.Fatal("mount planner unexpectedly ignored bounded optional budget")
	}
}

func TestAppendSandboxExecutableMountsRequiredMissingFailsEvenWhenOmittedFromPATH(t *testing.T) {
	root, workspace := t.TempDir(), t.TempDir()
	optional := filepath.Join(root, "bin", "optional")
	sandboxTestExecutable(t, optional, "#!/bin/sh\nexit 0\n")
	required := filepath.Join(root, "bin", "missing-required")
	if _, err := appendSandboxExecutableMountsRequired(nil, []string{optional}, workspace, required); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("missing mandatory shell provider was accepted: %v", err)
	}
}

func TestRequiredProviderAfterOptionalBudgetRunsInsideBubblewrap(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	root, workspace := t.TempDir(), t.TempDir()
	bin := filepath.Join(root, "bin")
	paths := make([]string, 0, 281)
	for i := 0; i < 280; i++ {
		file := filepath.Join(bin, fmt.Sprintf("optional-%03d", i))
		sandboxTestExecutable(t, file, "#!/bin/sh\nexit 0\n")
		paths = append(paths, file)
	}
	provider := filepath.Join(bin, "required-shell")
	sandboxTestExecutable(t, provider, "#!/bin/sh\nprintf required-provider-ok\n")
	paths = append(paths, provider)
	args := []string{
		"--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/",
		"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
	}
	args, err = appendSandboxExecutableMountsRequired(args, paths, workspace, provider)
	if err != nil {
		t.Fatal(err)
	}
	args = append(args, "--", provider)
	output, err := exec.Command(bwrap, args...).CombinedOutput()
	if err != nil {
		if strings.Contains(string(output), "Creating new namespace failed") || strings.Contains(string(output), "Operation not permitted") {
			t.Skipf("nested Bubblewrap unavailable: %s", output)
		}
		t.Fatalf("required provider was not executable inside Bubblewrap: %v: %s", err, output)
	}
	if string(output) != "required-provider-ok" {
		t.Fatalf("incorrect required-provider output: %q", output)
	}
}
