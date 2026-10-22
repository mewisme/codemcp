//go:build linux

package shell

import (
	"os"
	"os/exec"
	"path/filepath"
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
	if err != nil {
		t.Fatal(err)
	}
	if sandboxTestMountContains(args, "--ro-bind", library, library) ||
		sandboxTestMountContains(args, "--ro-bind", protected, protected) {
		t.Fatalf("ELF closure exposed protected library: %q", args)
	}
}
