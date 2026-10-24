package application

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/oslock"
)

func TestConfigLifecycleLockChild(t *testing.T) {
	root := os.Getenv("CM_CONFIG_LIFECYCLE_LOCK_CHILD")
	if root == "" {
		return
	}
	path, err := configMutationLockPath(root)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := oslock.Acquire(path, oslock.Exclusive)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	fmt.Println("lock-acquired")
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func holdConfigLifecycleLock(t *testing.T, root string) func() {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestConfigLifecycleLockChild$")
	cmd.Env = append(os.Environ(), "CM_CONFIG_LIFECYCLE_LOCK_CHILD="+root, "CM_CONFIG_DIR="+root)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ended := false
	t.Cleanup(func() {
		if !ended {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "lock-acquired" {
		t.Fatalf("child did not acquire configuration lock: %q, %v", line, err)
	}
	return func() {
		if ended {
			return
		}
		_ = stdin.Close()
		if err := cmd.Wait(); err != nil {
			t.Fatalf("child lock holder failed: %v", err)
		}
		ended = true
	}
}

func TestDestructiveConfigLifecycleWaitsForOtherProcess(t *testing.T) {
	for _, operation := range []struct {
		name string
		run  func(context.Context, string) error
	}{
		{"purge", PurgeStoredSecretsContext},
		{"remove", RemoveConfigRootContext},
		{"uninitialize", func(ctx context.Context, root string) error {
			return uninitializeContext(ctx, root, func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
				return nil, nil
			})
		}},
	} {
		t.Run(operation.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "managed-config")
			t.Setenv(configformat.EnvConfigDir, root)
			if err := configformat.SetRootPath(""); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = configformat.SetRootPath("") })
			if err := config.Save(config.Default()); err != nil {
				t.Fatal(err)
			}
			operatorRoot := filepath.Join(t.TempDir(), "operator-config")
			t.Setenv(configformat.EnvConfigDir, operatorRoot)
			if err := os.MkdirAll(operatorRoot, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(operatorRoot, "preserve"), []byte("untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			path, err := configMutationLockPath(root)
			if err != nil {
				t.Fatal(err)
			}
			release := holdConfigLifecycleLock(t, root)
			started := make(chan struct{})
			finished := make(chan error, 1)
			go func() {
				close(started)
				finished <- operation.run(context.Background(), root)
			}()
			<-started
			select {
			case err := <-finished:
				t.Fatalf("destructive operation bypassed cross-process lock: %v", err)
			case <-time.After(100 * time.Millisecond):
			}
			if _, err := os.Stat(filepath.Join(root, "config.json")); err != nil {
				t.Fatalf("configuration changed while lock was held: %v", err)
			}
			release()
			select {
			case err := <-finished:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("destructive operation did not resume after lock release")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("stable companion lock disappeared: %v", err)
			}
			if data, err := os.ReadFile(filepath.Join(operatorRoot, "preserve")); err != nil || string(data) != "untouched" {
				t.Fatalf("unrelated operator config changed: %q, %v", data, err)
			}
			if operation.name != "purge" {
				if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("owned root was not removed: %v", err)
				}
			}
		})
	}
}

func TestStaticSettingAndDestructiveLifecycleShareLock(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	release := holdConfigLifecycleLock(t, root)
	started := make(chan struct{})
	finished := make(chan error, 1)
	go func() {
		close(started)
		finished <- withStaticSettingTransaction(func() error { return config.ValidateExistingRootState(root) })
	}()
	<-started
	select {
	case err := <-finished:
		t.Fatalf("static mutation bypassed companion lock: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("static mutation did not resume")
	}
}

func TestConfigLifecycleSerializesWritesBeforeRemovalAndRejectsStaleWrite(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	allowSave := make(chan struct{})
	writerExited := make(chan struct{})
	defer func() {
		select {
		case <-allowSave:
		default:
			close(allowSave)
		}
		<-writerExited
	}()
	writeFinished := make(chan error, 1)
	go func() {
		defer close(writerExited)
		writeFinished <- withStaticSettingTransaction(func() error {
			close(entered)
			<-allowSave
			return config.Save(config.Default())
		})
	}()
	<-entered
	removeFinished := make(chan error, 1)
	go func() { removeFinished <- RemoveConfigRoot(root) }()
	select {
	case err := <-removeFinished:
		t.Fatalf("root removal raced an in-flight configuration write: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(allowSave)
	if err := <-writeFinished; err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-removeFinished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("root removal remained blocked after write completion")
	}
	called := false
	if err := withStaticSettingTransaction(func() error {
		called = true
		return config.Save(config.Default())
	}); err == nil || called {
		t.Fatalf("stale setting writer was permitted after root removal: called=%t err=%v", called, err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale mutation recreated removed root: %v", err)
	}
}

func TestConfigLifecycleLockRejectsSymlink(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	path, err := configMutationLockPath(root)
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, path); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := withConfigRootTransaction(root, func() error { return errors.New("unexpected callback") }); err == nil || !strings.Contains(err.Error(), "unsafe configuration lock") {
		t.Fatalf("symlink lock should be refused, got: %v", err)
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "preserve" {
		t.Fatalf("external file was changed: %q, %v", data, err)
	}
}

func TestConfigMutationLockIdentityStableAndRootSpecific(t *testing.T) {
	parent := t.TempDir()
	first := filepath.Join(parent, "first")
	second := filepath.Join(parent, "second")
	path, err := configMutationLockPath(first)
	if err != nil {
		t.Fatal(err)
	}
	again, err := configMutationLockPath(first)
	if err != nil {
		t.Fatal(err)
	}
	other, err := configMutationLockPath(second)
	if err != nil {
		t.Fatal(err)
	}
	if path != again || path == other || filepath.Dir(path) != parent {
		t.Fatalf("invalid companion lock identity: first=%s repeated=%s other=%s", path, again, other)
	}
}

func TestConfigLifecycleLockRejectsBroadPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX lock permission bits do not describe Windows ACL ownership")
	}
	root := filepath.Join(t.TempDir(), "config")
	path, err := configMutationLockPath(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	called := false
	if err := withConfigRootTransaction(root, func() error {
		called = true
		return nil
	}); err == nil || called {
		t.Fatalf("permissive configuration lock was accepted: called=%t err=%v", called, err)
	}
}
