package git

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestProcessErrorPreservesExitCodeAndOutput(t *testing.T) {
	root := t.TempDir()
	if _, err := OrThrow(context.Background(), root, "init", "--quiet"); err != nil {
		t.Fatal(err)
	}
	result, err := Run(context.Background(), root, "rev-parse", "--verify", "missing-ref")
	if err != nil || result.ExitCode == 0 || result.Stderr == "" {
		t.Fatalf("expected failed git result, got %#v, %v", result, err)
	}
	for _, invoke := range []func() (Result, error){
		func() (Result, error) {
			return OrThrow(context.Background(), root, "rev-parse", "--verify", "missing-ref")
		},
		func() (Result, error) {
			return OrThrowWithOptions(context.Background(), root, Options{}, "rev-parse", "--verify", "missing-ref")
		},
	} {
		returned, err := invoke()
		var processErr *ProcessError
		if !errors.As(err, &processErr) {
			t.Fatalf("expected structured process error, got %T: %v", err, err)
		}
		if returned != (Result{}) || processErr.Result != result || err.Error() != result.Stderr {
			t.Fatalf("incompatible failure: returned=%#v process=%#v err=%v", returned, processErr, err)
		}
	}
}

func TestProcessErrorMessageFallback(t *testing.T) {
	for _, tc := range []struct {
		result  Result
		message string
	}{
		{Result{ExitCode: 1, Stdout: "stdout", Stderr: "stderr"}, "stderr"},
		{Result{ExitCode: 1, Stdout: "stdout"}, "stdout"},
		{Result{ExitCode: 17}, "git exited with code 17"},
	} {
		if got := (&ProcessError{Result: tc.result}).Error(); got != tc.message {
			t.Fatalf("Error() = %q, want %q", got, tc.message)
		}
	}
}

func TestRunAndOrThrow(t *testing.T) {
	dir := t.TempDir()
	if result, err := Run(context.Background(), dir, "init", "--quiet"); err != nil || result.ExitCode != 0 {
		t.Fatalf("init result=%#v err=%v", result, err)
	}
	result, err := Run(context.Background(), dir, "rev-parse", "--is-inside-work-tree")
	if err != nil || result.ExitCode != 0 || result.Stdout != "true" {
		t.Fatalf("rev-parse result=%#v err=%v", result, err)
	}
	result, err = Run(context.Background(), dir, "rev-parse", "--verify", "missing-ref")
	if err != nil || result.ExitCode == 0 {
		t.Fatalf("missing ref result=%#v err=%v", result, err)
	}
	if _, err := OrThrow(context.Background(), dir, "rev-parse", "--verify", "missing-ref"); err == nil {
		t.Fatal("OrThrow accepted failed git command")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Run(ctx, dir, "status"); err == nil {
		t.Fatal("cancelled context accepted")
	}
}

func TestEnvironmentDisablesInteractiveFormatting(t *testing.T) {
	t.Setenv("PAGER", "less")
	values := map[string]string{}
	for _, item := range environment() {
		key, value, ok := strings.Cut(item, "=")
		if ok {
			values[key] = value
		}
	}
	if values["PAGER"] != "cat" || values["GIT_PAGER"] != "cat" || values["NO_COLOR"] != "1" {
		t.Fatalf("environment = %#v", values)
	}
	if runtime.GOOS != "windows" && values["PATH"] != os.Getenv("PATH") {
		t.Fatalf("PATH changed: %q", values["PATH"])
	}
}

func TestBoundedBufferKeepsTail(t *testing.T) {
	var buffer boundedBuffer
	input := strings.Repeat("x", maxOutputBytes+100)
	if written, err := buffer.Write([]byte(input)); err != nil || written != len(input) {
		t.Fatalf("write=%d err=%v", written, err)
	}
	output := buffer.String()
	if !buffer.truncated || !strings.HasPrefix(output, "[output truncated") || len(buffer.data) != maxOutputBytes {
		t.Fatalf("truncated=%t bytes=%d prefix=%q", buffer.truncated, len(buffer.data), output[:min(len(output), 40)])
	}
}

func TestGitProcessIgnoresAmbientRepositoryAndIndexOverrides(t *testing.T) {
	real := t.TempDir()
	foreign := t.TempDir()
	for _, root := range []string{real, foreign} {
		if _, err := OrThrow(context.Background(), root, "init", "--quiet"); err != nil {
			t.Fatal(err)
		}
	}
	index := filepath.Join(foreign, "foreign-index")
	if err := os.WriteFile(index, []byte("never touch"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_DIR", filepath.Join(foreign, ".git"))
	t.Setenv("GIT_WORK_TREE", foreign)
	t.Setenv("GIT_INDEX_FILE", index)
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "alias.rev-parse")
	t.Setenv("GIT_CONFIG_VALUE_0", "!false")
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(foreign, "override-config"))
	t.Setenv("GIT_EXEC_PATH", foreign)
	t.Setenv("GIT_TRACE", filepath.Join(foreign, "trace"))
	result, err := OrThrow(context.Background(), real, "rev-parse", "--show-toplevel")
	if err != nil || filepath.Clean(result.Stdout) != filepath.Clean(real) {
		t.Fatalf("Git repository selection redirected: %v %#v", err, result)
	}
	data, err := os.ReadFile(index)
	if err != nil || string(data) != "never touch" {
		t.Fatalf("hostile Git index mutated: %q err=%v", data, err)
	}
	if _, err := os.Stat(filepath.Join(foreign, "trace")); !os.IsNotExist(err) {
		t.Fatalf("inherited Git trace executed: %v", err)
	}
}

func TestManagedGitCommitDisablesRepositoryHooksWithoutDisablingIdentity(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell test hook fixture is Unix-specific")
	}
	root := t.TempDir()
	for _, args := range [][]string{{"init", "--quiet"}, {"config", "user.name", "Managed Commit"}, {"config", "user.email", "managed@example.com"}} {
		if _, err := OrThrow(context.Background(), root, args...); err != nil {
			t.Fatal(err)
		}
	}
	marker := filepath.Join(root, "hook-executed")
	hooks := filepath.Join(root, ".git", "hooks")
	script := "#!/bin/sh\necho unexpected > \"" + marker + "\"\nexit 1\n"
	if err := os.WriteFile(filepath.Join(hooks, "pre-commit"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "hello.txt"), []byte("hello"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := OrThrow(context.Background(), root, "add", "--", "hello.txt"); err != nil {
		t.Fatal(err)
	}
	result, err := OrThrow(context.Background(), root, "commit", "-m", "first")
	if err != nil {
		t.Fatalf("managed commit ran a user hook: %v", err)
	}
	if !strings.Contains(result.Stdout, "first") {
		t.Fatalf("commit result missing identity: %#v", result)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("untrusted hook was executed: %v", err)
	}
}

func TestGitNULStdoutPreservesWhitespaceAndOptionsValidate(t *testing.T) {
	root := t.TempDir()
	if _, err := OrThrow(context.Background(), root, "init", "--quiet"); err != nil {
		t.Fatal(err)
	}
	filename := " name with space "
	if err := os.WriteFile(filepath.Join(root, filename), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := OrThrow(context.Background(), root, "add", "--", filename); err != nil {
		t.Fatal(err)
	}
	result, err := OrThrow(context.Background(), root, "ls-files", "-z")
	if err != nil || result.Stdout != filename+"\x00" {
		t.Fatalf("NUL output lost whitespace: %#v err=%v", result, err)
	}
	if _, err := RunWithOptions(context.Background(), root, Options{IndexFile: "relative-index"}, "status"); err == nil {
		t.Fatal("relative trusted index path should be rejected")
	}
}
