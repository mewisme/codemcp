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
