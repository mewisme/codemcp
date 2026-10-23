//go:build linux

package shell

import (
	"archive/zip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func sandboxTestOperatorGoModuleCache(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "cache", "download"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, operatorGoModuleCacheReady), []byte(operatorGoModuleCacheSignature), 0600); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestOperatorGoModuleCacheCompilesOfflineDependencyInsideBubblewrap(t *testing.T) {
	if testing.Short() {
		t.Skip("offline Go compiler integration")
	}
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	goTool, err := exec.LookPath("go")
	if err != nil || !sandboxPathWithin("/usr", goTool) {
		t.Skip("trusted system Go toolchain unavailable")
	}
	workspace, proxy, scratch := t.TempDir(), t.TempDir(), t.TempDir()
	cache := sandboxTestOperatorGoModuleCache(t)
	t.Cleanup(func() {
		// Go makes extracted module directories readonly. Restore write
		// permission for the test-owned TempDir cleanup, not for the sandbox.
		_ = filepath.WalkDir(cache, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr == nil && entry.IsDir() {
				_ = os.Chmod(path, 0700)
			}
			return nil
		})
	})
	const module = "example.com/codemcp-fixture"
	const version = "v1.0.0"
	proxyVersion := filepath.Join(proxy, "example.com", "codemcp-fixture", "@v")
	if err := os.MkdirAll(proxyVersion, 0700); err != nil {
		t.Fatal(err)
	}
	moduleFile := []byte("module " + module + "\n\ngo 1.27.0\n")
	if err := os.WriteFile(filepath.Join(proxyVersion, version+".mod"), moduleFile, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proxyVersion, version+".info"), []byte(`{"Version":"v1.0.0","Time":"2026-01-01T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	archive, err := os.Create(filepath.Join(proxyVersion, version+".zip"))
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(archive)
	for name, contents := range map[string][]byte{
		"go.mod":     moduleFile,
		"fixture.go": []byte("package fixture\nfunc Answer() int { return 42 }\n"),
	} {
		entry, err := writer.Create(module + "@" + version + "/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write(contents); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "go.mod"), []byte("module example.com/qa\n\ngo 1.27.0\n\nrequire "+module+" "+version+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "main_test.go"), []byte("package qa\nimport (\"testing\"; fixture \""+module+"\")\nfunc TestOffline(t *testing.T){if fixture.Answer()!=42{t.Fatal(\"bad fixture\")}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, arguments := range [][]string{{"mod", "download"}, {"mod", "tidy"}, {"mod", "verify"}} {
		cmd := exec.Command(goTool, arguments...)
		cmd.Dir = workspace
		cmd.Env = append(os.Environ(), "GO111MODULE=on", "GOMODCACHE="+cache, "GOPATH="+t.TempDir(), "GOCACHE="+t.TempDir(), "GOPROXY=file://"+proxy, "GOSUMDB=off", "GOTOOLCHAIN=local", "GOWORK=off")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("prepare verified synthetic module cache: %v %s", err, output)
		}
	}
	// Trusted provisioning finalizes cache permissions after the last
	// download. Go's downloader may create writable metadata directories.
	if err := filepath.WalkDir(cache, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return os.Chmod(path, 0700)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		return os.Chmod(path, info.Mode().Perm()&^0022)
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(scratch, "go", "pkg", "mod"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, subdir := range []string{"cache", "home"} {
		if err := os.MkdirAll(filepath.Join(scratch, subdir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv(operatorGoModuleCacheEnv, cache)
	args := []string{
		"--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--tmpfs", "/",
		"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--bind", scratch, "/tmp", "--bind", workspace, workspace,
	}
	args, err = appendSandboxGoModuleCacheMount(args, workspace)
	if err != nil {
		t.Fatal(err)
	}
	args = append(args, "--chdir", workspace, "--", goTool, "test", "./...")
	cmd := exec.Command(bwrap, args...)
	cmd.Env = []string{"HOME=/tmp/home", "GOPATH=/tmp/go", "GOMODCACHE=/tmp/go/pkg/mod", "GOCACHE=/tmp/cache", "GOPROXY=off", "GOSUMDB=off", "GO111MODULE=on", "GOTOOLCHAIN=local", "GOWORK=off", "PATH=/usr/local/go/bin:/usr/bin:/bin"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		if strings.Contains(string(out), "Operation not permitted") || strings.Contains(string(out), "Creating new namespace failed") {
			t.Skipf("Bubblewrap namespaces unavailable: %s", out)
		}
		t.Fatalf("offline Go test inside Bubblewrap failed: %v: %s", err, out)
	}
	if !strings.Contains(string(out), "ok") {
		t.Fatalf("offline Go test did not report success: %q", out)
	}
}

func TestOperatorGoModuleCacheRequiresExplicitTrustAndMetadata(t *testing.T) {
	workspace := t.TempDir()
	t.Setenv(operatorGoModuleCacheEnv, "")
	initial := []string{"--tmpfs", "/"}
	args, err := appendSandboxGoModuleCacheMount(initial, workspace)
	if err != nil || len(args) != len(initial) {
		t.Fatalf("unconfigured cache changed sandbox mounts: %q: %v", args, err)
	}
	root := sandboxTestOperatorGoModuleCache(t)
	t.Setenv(operatorGoModuleCacheEnv, root)
	args, err = appendSandboxGoModuleCacheMount(initial, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) != len(initial)+3 || args[2] != "--ro-bind" || args[3] != root || args[4] != "/tmp/go/pkg/mod" {
		t.Fatalf("expected one readonly module subtree, got %q", args)
	}
	if err := os.Chmod(root, 0777); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxGoModuleCacheMount(initial, workspace); err == nil {
		t.Fatal("world-writable host cache was accepted")
	}
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	writableFile := filepath.Join(root, "cache", "download", "unsafe.mod")
	if err := os.WriteFile(writableFile, []byte("module unsafe"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(writableFile, 0666); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxGoModuleCacheMount(initial, workspace); err == nil {
		t.Fatal("group/world writable module metadata was accepted")
	}
}

func TestOperatorGoModuleCacheRejectsUnfinalizedOrLinkedSources(t *testing.T) {
	workspace := t.TempDir()
	root := sandboxTestOperatorGoModuleCache(t)
	t.Setenv(operatorGoModuleCacheEnv, root)
	if err := os.Remove(filepath.Join(root, operatorGoModuleCacheReady)); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
		t.Fatal("unfinalized stage was accepted")
	}
	if err := os.WriteFile(filepath.Join(root, operatorGoModuleCacheReady), []byte(operatorGoModuleCacheSignature), 0600); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(root, "golang.org", "x", "module")
	if err := os.MkdirAll(filepath.Dir(linked), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", linked); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
		t.Fatal("module stage with linked external host file was accepted")
	}
}

func TestOperatorGoModuleCacheRejectsHardlinkedSources(t *testing.T) {
	workspace := t.TempDir()
	root := sandboxTestOperatorGoModuleCache(t)
	t.Setenv(operatorGoModuleCacheEnv, root)
	source := filepath.Join(root, "golang.org", "fixture.txt")
	if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(source, filepath.Join(root, "golang.org", "hardlinked.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
		t.Fatal("hardlinked stage content was accepted")
	}
}

func TestOperatorGoModuleCacheRejectsCredentialPathsInStage(t *testing.T) {
	workspace := t.TempDir()
	for _, private := range []string{".ssh/id_rsa", "golang.org/.config/credentials", "cache/.aws/credentials", "cache/.local/state/token"} {
		t.Run(private, func(t *testing.T) {
			root := sandboxTestOperatorGoModuleCache(t)
			t.Setenv(operatorGoModuleCacheEnv, root)
			secret := filepath.Join(root, filepath.FromSlash(private))
			if err := os.MkdirAll(filepath.Dir(secret), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(secret, []byte("synthetic-secret"), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
				t.Fatal("protected host file was exported through module cache")
			}
		})
	}
}

func TestOperatorGoModuleCacheNeverImportsControlPlaneOrWorkspace(t *testing.T) {
	workspace := t.TempDir()
	for _, candidate := range []string{
		filepath.Join(workspace, "cache"),
		filepath.Join(t.TempDir(), ".cm", "runtime", "cache", "go-mod"),
		t.TempDir(),
	} {
		if err := os.MkdirAll(candidate, 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(operatorGoModuleCacheEnv, candidate)
		if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
			t.Fatalf("unsafe/incomplete Go cache source accepted: %q", candidate)
		}
	}
	root := sandboxTestOperatorGoModuleCache(t)
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	t.Setenv(operatorGoModuleCacheEnv, alias)
	if _, err := appendSandboxGoModuleCacheMount(nil, workspace); err == nil {
		t.Fatal("symlinked cache root was accepted")
	}
}

func TestOperatorGoModuleCacheMountRunsInRealBubblewrap(t *testing.T) {
	bwrap, err := exec.LookPath("bwrap")
	if err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace, scratch := t.TempDir(), t.TempDir()
	moduleCache := sandboxTestOperatorGoModuleCache(t)
	if err := os.WriteFile(filepath.Join(moduleCache, "cache", "download", "fixture.txt"), []byte("readonly-module-source"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(scratch, "go", "pkg", "mod"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(operatorGoModuleCacheEnv, moduleCache)
	args := []string{
		"--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/",
		"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--bind", scratch, "/tmp",
	}
	args, err = appendSandboxGoModuleCacheMount(args, workspace)
	if err != nil {
		t.Fatal(err)
	}
	args = append(args, "--", "/bin/sh", "-c", "cat /tmp/go/pkg/mod/cache/download/fixture.txt && test ! -w /tmp/go/pkg/mod/cache/download/fixture.txt")
	out, err := exec.Command(bwrap, args...).CombinedOutput()
	if err != nil {
		if strings.Contains(string(out), "Operation not permitted") || strings.Contains(string(out), "Creating new namespace failed") {
			t.Skipf("Bubblewrap namespaces not available: %s", out)
		}
		t.Fatalf("readonly Go module cache mount failed: %v %s", err, out)
	}
	if strings.TrimSpace(string(out)) != "readonly-module-source" {
		t.Fatalf("unexpected readonly module fixture: %q", out)
	}
}
