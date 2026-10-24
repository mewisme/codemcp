package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

type stopStatusTestManager struct {
	status  Status
	stopErr error
}

func (m stopStatusTestManager) Backend() string                      { return "test" }
func (m stopStatusTestManager) DefinitionMatches(Spec) (bool, error) { return true, nil }
func (m stopStatusTestManager) Install(Spec) error                   { return nil }
func (m stopStatusTestManager) Start(Spec) error                     { return nil }
func (m stopStatusTestManager) Stop(Spec) error                      { return m.stopErr }
func (m stopStatusTestManager) Uninstall(Spec) error                 { return nil }
func (m stopStatusTestManager) Status(Spec) (Status, error)          { return m.status, nil }

func TestStopBackendDoesNotSuppressStopErrorWhenRuntimeStateIsUnknown(t *testing.T) {
	stopErr := errors.New("stop failed")
	manager := stopStatusTestManager{
		status:  Status{Installed: true, RuntimeStateUnknown: true},
		stopErr: stopErr,
	}
	if err := StopBackend(manager, Spec{ID: "cm-user-test"}); !errors.Is(err, stopErr) {
		t.Fatalf("stop error=%v want=%v", err, stopErr)
	}
}

func TestStopBackendKeepsKnownAlreadyStoppedFallback(t *testing.T) {
	manager := stopStatusTestManager{
		status:  Status{Installed: true, Running: false, PID: 0},
		stopErr: errors.New("backend already stopped"),
	}
	if err := StopBackend(manager, Spec{ID: "cm-user-test"}); err != nil {
		t.Fatalf("known stopped backend returned error: %v", err)
	}
}

func TestSpecHelpers(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "config")
	spec, err := NewSpec(root, binary, ScopeUser, Account{Username: "tester"})
	if err != nil {
		t.Fatal(err)
	}
	if spec.ID != ID(root, ScopeUser) || spec.Scope != ScopeUser || spec.Binary != filepath.Clean(binary) || spec.Account.Username != "tester" {
		t.Fatalf("spec = %#v", spec)
	}
	if _, err := NewSpec("", binary, ScopeUser, Account{}); err == nil {
		t.Fatal("empty config root accepted")
	}
	if _, err := StableBinaryPath("definitely-not-a-real-cm-binary"); err == nil {
		t.Fatal("missing binary accepted")
	}
	spec.EnvironmentHash = "env-hash"
	joined := strings.Join(Args(spec), " ")
	for _, value := range []string{spec.ConfigRoot, spec.ID, string(spec.Scope), spec.EnvironmentHash} {
		if !strings.Contains(joined, value) {
			t.Fatalf("args %q missing %q", joined, value)
		}
	}
}

func TestMachineNamespaceUsesCM(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	if got, want := DefaultConfigRoot(Account{HomeDir: home}), filepath.Join(home, ".cm"); got != want {
		t.Fatalf("default config root = %q, want %q", got, want)
	}
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		id := ID(filepath.Join(home, ".cm"), scope)
		if !strings.HasPrefix(id, "cm-"+string(scope)+"-") {
			t.Fatalf("service id = %q", id)
		}
		if strings.Contains(id, "chatgpt-mcp") {
			t.Fatalf("service id contains legacy namespace: %q", id)
		}
	}
}

func TestRunCommand(t *testing.T) {
	output, err := runCommand("go", "env", "GOOS")
	if err != nil || strings.TrimSpace(output) == "" {
		t.Fatalf("go env output=%q err=%v", output, err)
	}
	if output, err := runCommand("go", "env", "-definitely-invalid-flag"); err == nil || output == "" {
		t.Fatalf("invalid command output=%q err=%v", output, err)
	}
	if _, ok := commandSucceeded("go", "env", "GOARCH"); !ok {
		t.Fatal("expected successful command")
	}
	if _, ok := commandSucceeded("definitely-not-a-real-cm-command"); ok {
		t.Fatal("missing command succeeded")
	}
}

func TestWaitRuntimeReadyUsesStatusUpdateWaitWithoutPollDelay(t *testing.T) {
	spec := Spec{ID: "cm-user-test", Scope: ScopeUser}
	notReady := runtimecontrol.RuntimeStatus{PID: 42, RunID: "run_test", Lifecycle: "tunnel_connecting", Starting: true, Managed: true, ServiceID: spec.ID, ServiceScope: string(spec.Scope)}
	ready := notReady
	ready.Starting = false
	probeCalls := 0
	probe := func(context.Context) (runtimecontrol.RuntimeStatus, bool, error) {
		probeCalls++
		if probeCalls == 1 {
			return notReady, true, nil
		}
		return ready, true, nil
	}
	waitCalls := 0
	waitUpdate := func(context.Context, runtimecontrol.RuntimeStatus) (runtimecontrol.RuntimeStatus, error) {
		waitCalls++
		return ready, nil
	}
	started := time.Now()
	status, err := waitRuntimeReady(t.Context(), spec, probe, nil, waitUpdate, "", time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	if status.Starting || waitCalls != 1 || probeCalls != 2 {
		t.Fatalf("status=%#v waitCalls=%d probeCalls=%d", status, waitCalls, probeCalls)
	}
	if elapsed := time.Since(started); elapsed >= 100*time.Millisecond {
		t.Fatalf("status update wait fell back to polling: %s", elapsed)
	}
}

func TestPrepareManagedBinaryStagesTransientGoBuildBinaryByContent(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(t.TempDir(), "go-build123", "b001", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("first-build"), 0755); err != nil {
		t.Fatal(err)
	}
	first, err := PrepareManagedBinary(root, source)
	if err != nil {
		t.Fatal(err)
	}
	if first == filepath.Clean(source) || !strings.Contains(filepath.ToSlash(first), "/runtime/bin/go-run/") {
		t.Fatalf("staged path = %q", first)
	}
	data, err := os.ReadFile(first)
	if err != nil || string(data) != "first-build" {
		t.Fatalf("staged binary data=%q err=%v", string(data), err)
	}
	if info, err := os.Stat(first); err != nil || runtime.GOOS != "windows" && info.Mode().Perm()&0111 == 0 {
		t.Fatalf("staged binary permissions are invalid: info=%v err=%v", info, err)
	}
	reused, err := PrepareManagedBinary(root, source)
	if err != nil || reused != first {
		t.Fatalf("reused path=%q err=%v want=%q", reused, err, first)
	}
	if err := os.WriteFile(source, []byte("second-build"), 0755); err != nil {
		t.Fatal(err)
	}
	second, err := PrepareManagedBinary(root, source)
	if err != nil {
		t.Fatal(err)
	}
	if second == first {
		t.Fatalf("changed binary reused staged path %q", second)
	}
}

func TestPrepareManagedBinaryRetainsReferencedGoRunStages(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	source := filepath.Join(t.TempDir(), "go-build123", "b001", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
		t.Fatal(err)
	}

	staged := make([]string, 0, 6)
	for index := 0; index < 6; index++ {
		if err := os.WriteFile(source, []byte(fmt.Sprintf("build-%d", index)), 0755); err != nil {
			t.Fatal(err)
		}
		prepared, err := PrepareManagedBinary(root, source)
		if err != nil {
			t.Fatal(err)
		}
		staged = append(staged, prepared)
	}
	for index, path := range staged {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != fmt.Sprintf("build-%d", index) {
			t.Fatalf("previous binary %d changed or removed: data=%q err=%v", index, data, err)
		}
	}
	if err := os.WriteFile(source, []byte("build-0"), 0755); err != nil {
		t.Fatal(err)
	}
	reused, err := PrepareManagedBinary(root, source)
	if err != nil || reused != staged[0] {
		t.Fatalf("active previous binary was not reusable: path=%q err=%v", reused, err)
	}
}

func TestStageGoRunBinaryPreservesNonStageEntries(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	stageRoot := filepath.Join(root, "runtime", "bin", "go-run")
	if err := os.MkdirAll(filepath.Join(stageRoot, ".build"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stageRoot, "custom-data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stageRoot, "source-root"), []byte("/tmp/source\n"), 0600); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{
		filepath.Join(stageRoot, ".build"),
		filepath.Join(stageRoot, "custom-data"),
		filepath.Join(stageRoot, "source-root"),
	} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("fixture missing before prune %q: %v", path, err)
		}
	}

	source := filepath.Join(t.TempDir(), "cm")
	if err := os.WriteFile(source, []byte("new-build"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := stageGoRunBinary(root, source, "cm", ""); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{
		filepath.Join(stageRoot, ".build"),
		filepath.Join(stageRoot, "custom-data"),
		filepath.Join(stageRoot, "source-root"),
	} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("non-stage entry removed %q: %v", path, err)
		}
	}
}

func TestStageGoRunBinaryRejectsModifiedPersistentBinary(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	source := filepath.Join(t.TempDir(), "go-build123", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, []byte("original-build"), 0755); err != nil {
		t.Fatal(err)
	}
	staged, err := PrepareManagedBinary(root, source)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("unexpected-content"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareManagedBinary(root, source); err == nil || !strings.Contains(err.Error(), "content does not match") {
		t.Fatalf("modified staged binary was accepted: %v", err)
	}
	data, err := os.ReadFile(staged)
	if err != nil || string(data) != "unexpected-content" {
		t.Fatalf("modified staged binary unexpectedly overwritten: %q err=%v", data, err)
	}
}

func TestStageGoRunBinaryRejectsLinkedAncestorsBeforeWriting(t *testing.T) {
	for _, relative := range []string{
		"runtime",
		filepath.Join("runtime", "bin"),
		filepath.Join("runtime", "bin", "go-run"),
		filepath.Join("runtime", "bin", "go-run", "hash"),
	} {
		t.Run(filepath.ToSlash(relative), func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", root)
			outside := t.TempDir()
			sentinel := filepath.Join(outside, "sentinel")
			if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(t.TempDir(), "cm")
			if err := os.WriteFile(source, []byte("linked-ancestor-build"), 0755); err != nil {
				t.Fatal(err)
			}
			hash, err := fileSHA256(source)
			if err != nil {
				t.Fatal(err)
			}
			linkPath := relative
			if filepath.Base(relative) == "hash" {
				linkPath = filepath.Join("runtime", "bin", "go-run", hash[:16])
			}
			linkPath = filepath.Join(root, linkPath)
			if err := os.MkdirAll(filepath.Dir(linkPath), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, linkPath); err != nil {
				t.Skipf("directory symlinks unavailable: %v", err)
			}
			if _, _, err := stageGoRunBinary(root, source, "cm", ""); err == nil {
				t.Fatal("stage accepted a linked ancestor")
			}
			assertOutsideStageFixtureUntouched(t, outside, sentinel)
			if info, err := os.Lstat(linkPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("linked directory changed: info=%v err=%v", info, err)
			}
		})
	}
}

func TestStageGoRunBinaryRejectsLinkedConfigRootBeforeWriting(t *testing.T) {
	for _, suffix := range []string{"", string(filepath.Separator), string(filepath.Separator) + "."} {
		t.Run(fmt.Sprintf("suffix-%q", suffix), func(t *testing.T) {
			outside := t.TempDir()
			sentinel := filepath.Join(outside, "sentinel")
			if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			root := filepath.Join(t.TempDir(), "config")
			if err := os.Symlink(outside, root); err != nil {
				t.Skipf("directory symlinks unavailable: %v", err)
			}
			t.Setenv("CM_CONFIG_DIR", root)
			source := filepath.Join(t.TempDir(), "cm")
			if err := os.WriteFile(source, []byte("linked-config-build"), 0755); err != nil {
				t.Fatal(err)
			}
			if destination, _, err := stageGoRunBinary(root+suffix, source, "cm", ""); err == nil || destination != "" {
				t.Fatalf("stage accepted linked config root: destination=%q err=%v", destination, err)
			}
			assertOutsideStageFixtureUntouched(t, outside, sentinel)
			if info, err := os.Lstat(root); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("config root link changed: info=%v err=%v", info, err)
			}
		})
	}
}

func TestValidateGoRunStageRootRejectsReplacedIdentity(t *testing.T) {
	for _, beforeOpen := range []bool{true, false} {
		t.Run(fmt.Sprintf("swap-before-open-%t", beforeOpen), func(t *testing.T) {
			parent := t.TempDir()
			rootPath := filepath.Join(parent, "config")
			if err := os.Mkdir(rootPath, 0700); err != nil {
				t.Fatal(err)
			}
			accepted, err := os.Lstat(rootPath)
			if err != nil {
				t.Fatal(err)
			}
			var root *os.Root
			if !beforeOpen {
				root, err = os.OpenRoot(rootPath)
				if err != nil {
					t.Fatal(err)
				}
				defer root.Close()
			}
			if err := os.Rename(rootPath, filepath.Join(parent, "moved-config")); err != nil {
				t.Skipf("directory rename unavailable: %v", err)
			}
			outside := t.TempDir()
			sentinel := filepath.Join(outside, "sentinel")
			if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, rootPath); err != nil {
				t.Skipf("directory symlinks unavailable: %v", err)
			}
			if beforeOpen {
				root, err = os.OpenRoot(rootPath)
				if err != nil {
					t.Fatal(err)
				}
				defer root.Close()
			}
			if err := validateGoRunStageRoot(rootPath, root, accepted); err == nil {
				t.Fatal("replaced config root symlink passed identity check")
			}
			assertOutsideStageFixtureUntouched(t, outside, sentinel)
			if err := os.Remove(rootPath); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(rootPath, 0700); err != nil {
				t.Fatal(err)
			}
			if err := validateGoRunStageRoot(rootPath, root, accepted); err == nil {
				t.Fatal("replacement directory passed root identity check")
			}
			assertOutsideStageFixtureUntouched(t, outside, sentinel)
		})
	}
}

func TestStageGoRunBinaryRejectsLinkedOrNonRegularTargets(t *testing.T) {
	for _, targetType := range []string{"symlink", "directory"} {
		t.Run(targetType, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", root)
			outside := t.TempDir()
			sentinel := filepath.Join(outside, "sentinel")
			if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(t.TempDir(), "cm")
			if err := os.WriteFile(source, []byte("non-regular-target-build"), 0755); err != nil {
				t.Fatal(err)
			}
			hash, err := fileSHA256(source)
			if err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(root, "runtime", "bin", "go-run", hash[:16], "cm")
			if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
				t.Fatal(err)
			}
			if targetType == "symlink" {
				if err := os.Symlink(sentinel, target); err != nil {
					t.Skipf("file symlinks unavailable: %v", err)
				}
			} else if err := os.Mkdir(target, 0700); err != nil {
				t.Fatal(err)
			}
			if _, _, err := stageGoRunBinary(root, source, "cm", ""); err == nil {
				t.Fatal("stage accepted a non-regular binary target")
			}
			assertOutsideStageFixtureUntouched(t, outside, sentinel)
		})
	}
}

func TestStageGoRunBinaryRejectsLinkedSourceMetadataBeforeWriting(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	outside := t.TempDir()
	sentinel := filepath.Join(outside, "sentinel")
	if err := os.WriteFile(sentinel, []byte("outside-untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	metadata := filepath.Join(root, "runtime", "bin", "go-run", "source-root")
	if err := os.MkdirAll(filepath.Dir(metadata), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sentinel, metadata); err != nil {
		t.Skipf("file symlinks unavailable: %v", err)
	}
	source := filepath.Join(t.TempDir(), "cm")
	if err := os.WriteFile(source, []byte("metadata-guard-build"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := stageGoRunBinary(root, source, "cm", "source-root-present"); err == nil {
		t.Fatal("stage accepted linked source metadata")
	}
	hash, err := fileSHA256(source)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(root, "runtime", "bin", "go-run", hash[:16])); !os.IsNotExist(err) {
		t.Fatalf("created a hash directory before rejecting linked metadata: %v", err)
	}
	assertOutsideStageFixtureUntouched(t, outside, sentinel)
}

func TestStageGoRunBinaryAllowsSymlinkBeforeConfigRoot(t *testing.T) {
	actualParent := t.TempDir()
	alias := filepath.Join(t.TempDir(), "linked-parent")
	if err := os.Symlink(actualParent, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	root := filepath.Join(alias, "config")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CM_CONFIG_DIR", root)
	source := filepath.Join(t.TempDir(), "cm")
	if err := os.WriteFile(source, []byte("allowed-ancestor-build"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := stageGoRunBinary(root, source, "cm", ""); err != nil {
		t.Fatalf("ancestor symlink above config root was rejected: %v", err)
	}
}

func assertOutsideStageFixtureUntouched(t *testing.T, outside, sentinel string) {
	t.Helper()
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "outside-untouched" {
		t.Fatalf("outside sentinel changed: data=%q err=%v", data, err)
	}
	entries, err := os.ReadDir(outside)
	if err != nil || len(entries) != 1 || entries[0].Name() != "sentinel" {
		t.Fatalf("staging created files outside root: entries=%v err=%v", entries, err)
	}
}

func TestManagedServiceIDRetainsLexicalConfigRootIdentity(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "config")
	alias := filepath.Join(parent, "config-alias")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(parent, "cm")
	if err := os.WriteFile(binary, []byte("installed"), 0755); err != nil {
		t.Fatal(err)
	}
	canonical, err := NewSpec(root, binary, ScopeUser, Account{})
	if err != nil {
		t.Fatal(err)
	}
	if canonical.ID != ID(root, ScopeUser) || ID(filepath.Join(root, "."), ScopeUser) != canonical.ID {
		t.Fatalf("lexically equivalent root rekeyed service: %#v", canonical)
	}
	if err := os.Symlink(root, alias); err != nil {
		t.Skipf("symlink creation unavailable: %v", err)
	}
	aliased, err := NewSpec(alias, binary, ScopeUser, Account{})
	if err != nil {
		t.Fatal(err)
	}
	if canonical.ID != ID(root, ScopeUser) || aliased.ID != ID(alias, ScopeUser) || canonical.ID == aliased.ID {
		t.Fatalf("service identity unexpectedly rekeyed across root aliases: canonical=%q alias=%q", canonical.ID, aliased.ID)
	}
}

func TestPrepareManagedBinaryKeepsNormalBinaryPath(t *testing.T) {
	source := filepath.Join(t.TempDir(), "cm")
	if err := os.WriteFile(source, []byte("installed-build"), 0755); err != nil {
		t.Fatal(err)
	}
	prepared, err := PrepareManagedBinary(t.TempDir(), source)
	if err != nil {
		t.Fatal(err)
	}
	if prepared != filepath.Clean(source) {
		t.Fatalf("prepared path=%q want=%q", prepared, source)
	}
}
