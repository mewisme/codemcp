//go:build linux

package shell

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAppendSandboxExecutableMountsELFRunpathLibrary(t *testing.T) {
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skipf("C compiler unavailable: %v", err)
	}
	root, workspace := t.TempDir(), t.TempDir()
	bin, lib := filepath.Join(root, "bin"), filepath.Join(root, "lib")
	for _, directory := range []string{bin, lib} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	librarySource := filepath.Join(root, "library.c")
	programSource := filepath.Join(root, "program.c")
	if err := os.WriteFile(librarySource, []byte("int sandbox_fixture_answer(void) {return 42;}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(programSource, []byte("extern int sandbox_fixture_answer(void); int main(void) {return sandbox_fixture_answer() != 42;}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	library := filepath.Join(lib, "libcm_sandbox_fixture.so")
	program := filepath.Join(bin, "sandbox-fixture-program")
	for _, arguments := range [][]string{
		{"-shared", "-fPIC", "-o", library, librarySource},
		{"-o", program, programSource, "-L" + lib, "-lcm_sandbox_fixture", "-Wl,-rpath,$ORIGIN/../lib"},
	} {
		cmd := exec.Command(cc, arguments...)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("compile synthetic ELF fixture: %v %s", err, output)
		}
	}
	args, err := appendSandboxExecutableMounts(nil, []string{program}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if !sandboxTestMountContains(args, "--ro-bind", program, program) ||
		!sandboxTestMountContains(args, "--ro-bind", library, library) {
		t.Fatalf("ELF RUNPATH library was not mapped individually: %q", args)
	}
	if sandboxTestMountContains(args, "--ro-bind", lib, lib) || sandboxTestMountContains(args, "--bind", lib, lib) {
		t.Fatalf("ELF dependency closure bound the full host directory: %q", args)
	}
	if bwrap, err := exec.LookPath("bwrap"); err == nil {
		// Exercise the system loader and custom DT_NEEDED library in a
		// namespace that exposes only the selected ELF files and system roots.
		args := []string{
			"--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/",
			"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
			"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
			"--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
		}
		args, err = appendSandboxExecutableMountsRequired(args, []string{program}, workspace, program)
		if err != nil {
			t.Fatal(err)
		}
		args = append(args, "--", program)
		out, err := exec.Command(bwrap, args...).CombinedOutput()
		if err != nil {
			if strings.Contains(string(out), "Operation not permitted") || strings.Contains(string(out), "Creating new namespace failed") {
				t.Skipf("nested Bubblewrap unavailable: %s", out)
			}
			t.Fatalf("dynamic ELF dependency failed to execute inside Bubblewrap: %v: %s", err, out)
		}
	}
}

func TestAppendSandboxExecutableMountsDoesNotMapProtectedELFLibrary(t *testing.T) {
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skipf("C compiler unavailable: %v", err)
	}
	root, workspace := t.TempDir(), t.TempDir()
	bin, protected := filepath.Join(root, "bin"), filepath.Join(root, ".ssh")
	for _, directory := range []string{bin, protected} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	libSource, programSource := filepath.Join(root, "library.c"), filepath.Join(root, "program.c")
	if err := os.WriteFile(libSource, []byte("int private_library(void){return 1;}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(programSource, []byte("extern int private_library(void); int main(void){return !private_library();}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	library, program := filepath.Join(protected, "libprivate_fixture.so"), filepath.Join(bin, "private-fixture-program")
	for _, args := range [][]string{
		{"-shared", "-fPIC", "-o", library, libSource},
		{"-o", program, programSource, "-L" + protected, "-lprivate_fixture", "-Wl,-rpath,$ORIGIN/../.ssh"},
	} {
		if output, err := exec.Command(cc, args...).CombinedOutput(); err != nil {
			t.Fatalf("compile private fixture: %v %s", err, output)
		}
	}
	args, err := appendSandboxExecutableMounts(nil, []string{program}, workspace)
	if !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("protected required ELF dependency was not rejected: %v, args=%q", err, args)
	}
}

func TestAppendSandboxExecutableMountsRejectsMissingELFRunpathLibrary(t *testing.T) {
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skipf("C compiler unavailable: %v", err)
	}
	root, workspace := t.TempDir(), t.TempDir()
	bin, lib := filepath.Join(root, "bin"), filepath.Join(root, "lib")
	for _, path := range []string{bin, lib} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	libSource, programSource := filepath.Join(root, "lib.c"), filepath.Join(root, "main.c")
	if err := os.WriteFile(libSource, []byte("int missing_fixture(void){return 1;}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(programSource, []byte("extern int missing_fixture(void); int main(void){return !missing_fixture();}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	library, program := filepath.Join(lib, "libcm_unavailable_fixture.so"), filepath.Join(bin, "requires-missing")
	for _, arguments := range [][]string{{"-shared", "-fPIC", "-o", library, libSource}, {"-o", program, programSource, "-L" + lib, "-lcm_unavailable_fixture", "-Wl,-rpath,$ORIGIN/../lib"}} {
		if out, err := exec.Command(cc, arguments...).CombinedOutput(); err != nil {
			t.Fatalf("compile ELF fixture: %v %s", err, out)
		}
	}
	if err := os.Remove(library); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxExecutableMounts(nil, []string{program}, workspace); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("required missing ELF dependency was accepted: %v", err)
	}
}
