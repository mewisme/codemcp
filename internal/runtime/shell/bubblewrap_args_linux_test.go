//go:build linux

package shell

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

func TestPrepareBubblewrapArgumentsInline(t *testing.T) {
	want := []string{"--unshare-all", "--", "/bin/sh", "-c", "true"}
	actual, file, err := prepareBubblewrapArguments(want, t.TempDir())
	if err != nil || file != nil || !reflect.DeepEqual(actual, want) {
		t.Fatalf("inline Bubblewrap arguments incorrect: %q %v %v", actual, file, err)
	}
}

func TestPrepareBubblewrapArgumentsLargeManifest(t *testing.T) {
	args := []string{"--tmpfs", "/"}
	for i := 0; i < 1200; i++ {
		path := fmt.Sprintf("/safe/bin/tool-%04d", i)
		args = append(args, "--ro-bind", path, path)
	}
	args = append(args, "--", "/bin/sh", "-c", "printf ok")
	wrapped, file, err := prepareBubblewrapArguments(args, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(wrapped, []string{"--args", "3", "--", "/bin/sh", "-c", "printf ok"}) || file == nil {
		t.Fatalf("expected fd transport: args=%q file=%v", wrapped, file)
	}
	defer file.Close()
	if _, err := os.Stat(file.Name()); !os.IsNotExist(err) {
		t.Fatalf("argument manifest remained on disk: %v", err)
	}
	data, err := io.ReadAll(file)
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Split(strings.TrimSuffix(string(data), "\x00"), "\x00")
	if !reflect.DeepEqual(got, args[:len(args)-4]) {
		t.Fatalf("fd manifest lost or reordered options: got=%d want=%d", len(got), len(args)-4)
	}
	if bytes.Contains(data, []byte("--setenv\x00")) {
		t.Fatal("environment-injection option was unexpectedly added")
	}
}

func TestPrepareBubblewrapArgumentsRejectsNUL(t *testing.T) {
	if _, file, err := prepareBubblewrapArguments([]string{"--", "/bin/sh\x00bad"}, t.TempDir()); err == nil || file != nil {
		t.Fatalf("NUL-containing argument accepted: %v", err)
	}
}

func TestPrepareBubblewrapArgumentsFDTransport(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	// The --version option terminates option parsing without creating a
	// sandbox, so this verifies fd inheritance even in a nested test runner.
	args := make([]string, 904)
	for i := range args {
		args[i] = "--version"
	}
	copy(args[len(args)-4:], []string{"--", "/bin/sh", "-c", "true"})
	wrapped, file, err := prepareBubblewrapArguments(args, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if file == nil {
		t.Fatal("expected Bubblewrap fd argument transport")
	}
	defer file.Close()
	cmd := exec.Command(bwrap, wrapped...)
	cmd.ExtraFiles = []*os.File{file}
	output, err := cmd.CombinedOutput()
	if err != nil || !bytes.Contains(output, []byte("bubblewrap")) {
		t.Fatalf("Bubblewrap rejected inherited argument fd: %v %q", err, output)
	}
}

func TestPrepareBubblewrapArgumentsRejectsManifestWithoutCommand(t *testing.T) {
	args := make([]string, 900)
	for i := range args {
		args[i] = "--tmpfs"
	}
	if _, f, err := prepareBubblewrapArguments(args, t.TempDir()); err == nil || f != nil {
		t.Fatalf("missing Bubblewrap command accepted: %v", err)
	}
}

func TestPrepareBubblewrapArgumentsRejectsTooManyParsedArguments(t *testing.T) {
	args := make([]string, 8193)
	for i := range args {
		args[i] = "--unshare-net"
	}
	args[len(args)-2] = "--"
	args[len(args)-1] = "/bin/true"
	if _, f, err := prepareBubblewrapArguments(args, t.TempDir()); err == nil || f != nil {
		t.Fatalf("Bubblewrap argument count beyond safety budget accepted: %v", err)
	}
}

func TestPrepareBubblewrapArgumentsStartsBackgroundWithFD(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	args := []string{
		"--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/",
		"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
	}
	for i := 0; i < 400; i++ {
		args = append(args, "--dir", fmt.Sprintf("/tmp/fixture-%03d", i))
	}
	args = append(args, "--", "/bin/sh", "-c", "printf background-sandbox-ok")
	wrapped, manifest, err := prepareBubblewrapArguments(args, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if manifest == nil {
		t.Fatal("large background launch did not use argument fd")
	}
	defer manifest.Close()
	cmd := exec.Command(bwrap, wrapped...)
	cmd.ExtraFiles = []*os.File{manifest}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start Bubblewrap process with inherited fd: %v", err)
	}
	if err := cmd.Wait(); err != nil {
		if strings.Contains(stderr.String(), "Operation not permitted") || strings.Contains(stderr.String(), "Creating new namespace failed") {
			t.Skipf("nested Bubblewrap namespaces unavailable: %s", stderr.String())
		}
		t.Fatalf("background Bubblewrap process failed: %v: %s", err, stderr.String())
	}
	if stdout.String() != "background-sandbox-ok" {
		t.Fatalf("unexpected background Bubblewrap output: %q", stdout.String())
	}
}
