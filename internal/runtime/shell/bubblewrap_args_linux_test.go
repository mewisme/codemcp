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
	if !reflect.DeepEqual(wrapped, []string{"--args", "3"}) || file == nil {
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
	if !reflect.DeepEqual(got, args) {
		t.Fatalf("fd manifest lost or reordered arguments: got=%d want=%d", len(got), len(args))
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
	args := make([]string, 900)
	for i := range args {
		args[i] = "--version"
	}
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
