package service

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrepareManagedRestartBinaryBuildsGoRunDevelopmentRuntime(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	t.Chdir(sourceRoot)
	t.Setenv("PWD", sourceRoot)

	configRoot := t.TempDir()
	source := filepath.Join(t.TempDir(), "go-build123", "b001", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("old-dev-binary"), 0755); err != nil {
		t.Fatal(err)
	}

	calls := installDevelopmentBuildFakes(t, []byte("rebuilt-dev-binary"))
	prepared, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, source)
	if err != nil {
		t.Fatal(err)
	}
	if !stagedGoRunBinary(configRoot, prepared) {
		t.Fatalf("prepared binary = %q", prepared)
	}
	data, err := os.ReadFile(prepared)
	if err != nil || string(data) != "rebuilt-dev-binary" {
		t.Fatalf("prepared data=%q err=%v", string(data), err)
	}
	storedRoot, err := loadGoRunSourceRoot(configRoot)
	if err != nil || storedRoot != sourceRoot {
		t.Fatalf("stored source root=%q err=%v want=%q", storedRoot, err, sourceRoot)
	}
	if got := strings.Join(*calls, "\n"); !strings.Contains(got, "pnpm --dir desktop build:embedded") || !strings.Contains(got, "go build ") {
		t.Fatalf("build calls:\n%s", got)
	}
}

func TestPrepareManagedRestartBinaryRebuildsStagedGoRunFromPersistedSource(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	t.Chdir(sourceRoot)
	t.Setenv("PWD", sourceRoot)

	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	protectedFiles := map[string]string{
		"config.json":        `{"existing":true}`,
		"credentials.sqlite": "persistent-secret-placeholder",
	}
	for name, contents := range protectedFiles {
		if err := os.WriteFile(filepath.Join(configRoot, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	source := filepath.Join(t.TempDir(), "go-build456", "b001", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("initial-dev-binary"), 0755); err != nil {
		t.Fatal(err)
	}
	initialSpec, err := NewSpec(configRoot, source, ScopeUser, Account{})
	if err != nil {
		t.Fatal(err)
	}
	staged, err := PrepareManagedBinary(configRoot, source)
	if err != nil {
		t.Fatal(err)
	}

	outside := t.TempDir()
	t.Chdir(outside)
	t.Setenv("PWD", outside)
	calls := installDevelopmentBuildFakes(t, []byte("second-dev-binary"))

	prepared, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, staged)
	if err != nil {
		t.Fatal(err)
	}
	if prepared == staged {
		t.Fatalf("rebuilt development binary reused old path %q", prepared)
	}
	oldData, err := os.ReadFile(staged)
	if err != nil || string(oldData) != "initial-dev-binary" {
		t.Fatalf("active previous binary changed: data=%q err=%v", oldData, err)
	}
	data, err := os.ReadFile(prepared)
	if err != nil || string(data) != "second-dev-binary" {
		t.Fatalf("prepared data=%q err=%v", string(data), err)
	}
	if len(*calls) != 2 {
		t.Fatalf("build calls=%v", *calls)
	}
	restartedSpec, err := NewSpec(configRoot, prepared, ScopeUser, Account{})
	if err != nil {
		t.Fatal(err)
	}
	if restartedSpec.ID != initialSpec.ID || restartedSpec.ConfigRoot != initialSpec.ConfigRoot {
		t.Fatalf("restart rekeyed service: initial=%#v restarted=%#v", initialSpec, restartedSpec)
	}
	for name, expected := range protectedFiles {
		data, err := os.ReadFile(filepath.Join(configRoot, name))
		if err != nil || string(data) != expected {
			t.Fatalf("protected %s changed: data=%q err=%v", name, data, err)
		}
	}
}

func TestPrepareManagedRestartBinaryReusesIdenticalBuildWithoutReplacingActiveStage(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	t.Chdir(sourceRoot)
	t.Setenv("PWD", sourceRoot)
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	source := filepath.Join(t.TempDir(), "go-build-reuse", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("unchanged-dev-binary"), 0755); err != nil {
		t.Fatal(err)
	}
	staged, err := PrepareManagedBinary(configRoot, source)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(staged)
	if err != nil {
		t.Fatal(err)
	}
	installDevelopmentBuildFakes(t, []byte("unchanged-dev-binary"))
	prepared, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, staged)
	if err != nil {
		t.Fatal(err)
	}
	if prepared != staged {
		t.Fatalf("identical rebuild changed staged binary: before=%q after=%q", staged, prepared)
	}
	after, err := os.Stat(prepared)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("active staged binary was replaced: before=%v after=%v err=%v", before, after, err)
	}
	data, err := os.ReadFile(prepared)
	if err != nil || string(data) != "unchanged-dev-binary" {
		t.Fatalf("active staged content changed: data=%q err=%v", data, err)
	}
}

func TestPrepareManagedRestartBinaryRepairsInvalidSourceRootFromWorkingTree(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	t.Chdir(sourceRoot)
	t.Setenv("PWD", sourceRoot)
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	source := filepath.Join(t.TempDir(), "go-build-repair", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("original-dev-binary"), 0755); err != nil {
		t.Fatal(err)
	}
	staged, err := PrepareManagedBinary(configRoot, source)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(goRunSourceRootPath(configRoot), []byte("/invalid/stale/source\n"), 0600); err != nil {
		t.Fatal(err)
	}
	installDevelopmentBuildFakes(t, []byte("repaired-dev-binary"))
	prepared, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, staged)
	if err != nil {
		t.Fatal(err)
	}
	if prepared == staged {
		t.Fatalf("changed development build reused active binary %q", prepared)
	}
	storedRoot, err := loadGoRunSourceRoot(configRoot)
	if err != nil || storedRoot != sourceRoot {
		t.Fatalf("source root recovery=%q err=%v want=%q", storedRoot, err, sourceRoot)
	}
	oldContents, err := os.ReadFile(staged)
	if err != nil || string(oldContents) != "original-dev-binary" {
		t.Fatalf("active binary changed during metadata repair: data=%q err=%v", oldContents, err)
	}
}

func TestPrepareManagedRestartBinaryRejectsLinkedBuildDirectories(t *testing.T) {
	for _, relative := range []string{
		"config-root",
		"runtime",
		filepath.Join("runtime", "bin"),
		filepath.Join("runtime", "bin", "go-run"),
		filepath.Join("runtime", "bin", "go-run", ".build"),
	} {
		t.Run(filepath.ToSlash(relative), func(t *testing.T) {
			sourceRoot := writeDevelopmentSourceFixture(t)
			t.Chdir(sourceRoot)
			t.Setenv("PWD", sourceRoot)
			configRoot := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", configRoot)
			outside := t.TempDir()
			sentinel := filepath.Join(outside, "keep")
			if err := os.WriteFile(sentinel, []byte("not-modified"), 0600); err != nil {
				t.Fatal(err)
			}
			if relative == "config-root" {
				configRoot = filepath.Join(t.TempDir(), "config")
			} else {
				link := filepath.Join(configRoot, relative)
				if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
					t.Fatal(err)
				}
			}
			link := configRoot
			if relative != "config-root" {
				link = filepath.Join(configRoot, relative)
			}
			if err := os.Symlink(outside, link); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}
			calls := installDevelopmentBuildFakes(t, []byte("should-not-build"))
			binary := filepath.Join(t.TempDir(), "go-build-restart", "exe", "cm")
			if _, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, binary); err == nil {
				t.Fatal("linked build directory was accepted")
			}
			if len(*calls) != 0 {
				t.Fatalf("build commands executed before directory safety check: %v", *calls)
			}
			data, err := os.ReadFile(sentinel)
			if err != nil || string(data) != "not-modified" {
				t.Fatalf("outside sentinel changed: data=%q err=%v", data, err)
			}
			if entries, err := os.ReadDir(outside); err != nil || len(entries) != 1 {
				t.Fatalf("build wrote through linked directory: entries=%v err=%v", entries, err)
			}
		})
	}
}

func TestGoRunBuildOutputIsSeparateFromConfigAndRemoved(t *testing.T) {
	configRoot := t.TempDir()
	output, cleanup, err := createGoRunBuildOutputPath(configRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	buildDir := filepath.Dir(output)
	if relative, err := filepath.Rel(configRoot, buildDir); err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		t.Fatalf("build output inside managed config root: %s", output)
	}
	if err := os.WriteFile(output, []byte("build-output"), 0600); err != nil {
		t.Fatal(err)
	}
	cleanup()
	if _, err := os.Stat(buildDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary build directory was not removed: %v", err)
	}
}

func TestGoRunBuildOutputRejectsTempInsideConfig(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("TMPDIR", configRoot)
	t.Setenv("TMP", configRoot)
	t.Setenv("TEMP", configRoot)
	output, cleanup, err := createGoRunBuildOutputPath(configRoot)
	if cleanup != nil {
		cleanup()
	}
	if err == nil || output != "" {
		t.Fatalf("managed config root accepted as build temp: output=%q err=%v", output, err)
	}
}

func TestGoRunSourceMetadataRejectsSymlinks(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	metadata := goRunSourceRootPath(configRoot)
	if err := os.MkdirAll(filepath.Dir(metadata), 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside-source-root")
	contents := []byte(sourceRoot + "\n")
	if err := os.WriteFile(outside, contents, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, metadata); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := loadGoRunSourceRoot(configRoot); err == nil {
		t.Fatal("linked source metadata was trusted")
	}
	if err := saveGoRunSourceRoot(configRoot, sourceRoot); err == nil {
		t.Fatal("linked source metadata was replaced")
	}
	data, err := os.ReadFile(outside)
	if err != nil || string(data) != string(contents) {
		t.Fatalf("outside source metadata changed: data=%q err=%v", data, err)
	}
}

func TestPrepareManagedRestartBinaryKeepsStableCMWithoutBuild(t *testing.T) {
	source := filepath.Join(t.TempDir(), "cm")
	if err := os.WriteFile(source, []byte("installed"), 0755); err != nil {
		t.Fatal(err)
	}
	previousCommand := developmentCommand
	previousLookPath := developmentLookPath
	developmentCommand = func(context.Context, string, string, ...string) (string, error) {
		t.Fatal("stable cm restart unexpectedly invoked development build")
		return "", nil
	}
	developmentLookPath = func(string) (string, error) {
		t.Fatal("stable cm restart unexpectedly resolved frontend tooling")
		return "", errors.New("unreachable")
	}
	t.Cleanup(func() {
		developmentCommand = previousCommand
		developmentLookPath = previousLookPath
	})

	prepared, err := PrepareManagedRestartBinaryContext(t.Context(), t.TempDir(), source)
	if err != nil {
		t.Fatal(err)
	}
	if prepared != filepath.Clean(source) {
		t.Fatalf("prepared=%q want=%q", prepared, source)
	}
}

func TestStagedGoRunRestartRequiresKnownSourceRoot(t *testing.T) {
	configRoot := t.TempDir()
	staged := filepath.Join(configRoot, "runtime", "bin", "go-run", "deadbeef", "cm")
	if err := os.MkdirAll(filepath.Dir(staged), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("staged"), 0755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	t.Chdir(outside)
	t.Setenv("PWD", outside)

	_, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, staged)
	if err == nil || !strings.Contains(err.Error(), "source root is unavailable") {
		t.Fatalf("error=%v", err)
	}
}

func TestPrepareManagedRestartBinaryPreservesGoCache(t *testing.T) {
	for _, cacheKind := range []string{"owned", "external"} {
		t.Run(cacheKind, func(t *testing.T) {
			sourceRoot := writeDevelopmentSourceFixture(t)
			t.Chdir(sourceRoot)
			t.Setenv("PWD", sourceRoot)
			configRoot := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", configRoot)
			cacheRoot := filepath.Join(configRoot, "runtime", "cache", "go-build")
			if cacheKind == "external" {
				cacheRoot = filepath.Join(t.TempDir(), "go-build")
			}
			if err := os.MkdirAll(cacheRoot, 0700); err != nil {
				t.Fatal(err)
			}
			marker := filepath.Join(cacheRoot, "active-build-entry")
			original := []byte(strings.Repeat("x", 1025))
			if err := os.WriteFile(marker, original, 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("GOCACHE", cacheRoot)
			source := filepath.Join(t.TempDir(), "go-build789", "b001", "exe", "cm")
			if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(source, []byte("before-restart"), 0755); err != nil {
				t.Fatal(err)
			}
			installDevelopmentBuildFakes(t, []byte("after-restart"))
			if _, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, source); err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(marker)
			if err != nil || string(data) != string(original) {
				t.Fatalf("live %s Go cache was altered: data=%q err=%v", cacheKind, data, err)
			}
		})
	}
}

func writeDevelopmentSourceFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte("module go.mewis.me/codemcp\n\ngo 1.27\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "desktop"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "desktop", "package.json"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return root
}

func installDevelopmentBuildFakes(t *testing.T, binary []byte) *[]string {
	t.Helper()
	previousCommand := developmentCommand
	previousLookPath := developmentLookPath
	calls := []string{}
	developmentLookPath = func(name string) (string, error) {
		if name == "pnpm" {
			return "pnpm", nil
		}
		return "", errors.New("not found")
	}
	developmentCommand = func(_ context.Context, dir, name string, args ...string) (string, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		if name == "go" {
			output := ""
			for index := 0; index+1 < len(args); index++ {
				if args[index] == "-o" {
					output = args[index+1]
					break
				}
			}
			if output == "" {
				t.Fatalf("go build missing -o: %v", args)
			}
			if err := os.WriteFile(output, binary, 0755); err != nil {
				t.Fatal(err)
			}
		}
		if dir == "" {
			t.Fatal("development command missing source directory")
		}
		return "", nil
	}
	t.Cleanup(func() {
		developmentCommand = previousCommand
		developmentLookPath = previousLookPath
	})
	return &calls
}
