package secretstore

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestFileSnapshotChild(t *testing.T) {
	root := os.Getenv("CM_SECRET_SNAPSHOT_CHILD_ROOT")
	if root == "" {
		return
	}
	err := WithExclusiveFileSnapshot(root, func(store *Store) error {
		if _, err := store.Get(AccountName(DomainAuth, "snapshot")); err != nil {
			return err
		}
		fmt.Println("snapshot-locked")
		_, err := io.Copy(io.Discard, os.Stdin)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestFileSnapshotFencesCrossProcessWriters(t *testing.T) {
	root := t.TempDir()
	account := AccountName(DomainAuth, "snapshot")
	store := New(root)
	if err := store.Put(account, "initial"); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(executable, "-test.run=^TestFileSnapshotChild$")
	cmd.Env = append(os.Environ(), "CM_SECRET_SNAPSHOT_CHILD_ROOT="+root, "CM_CONFIG_DIR="+root)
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
	waited := false
	t.Cleanup(func() {
		if !waited {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "snapshot-locked" {
		t.Fatalf("child did not hold the source lock: %q %v", line, err)
	}
	result := make(chan error, 1)
	go func() { result <- New(root).Put(account, "later") }()
	select {
	case err := <-result:
		t.Fatalf("file-backed writer entered a held snapshot: %v", err)
	case <-time.After(120 * time.Millisecond):
	}
	if value, err := New(root).Get(account); err != nil || value != "initial" {
		t.Fatalf("snapshot source changed while locked: %q %v", value, err)
	}
	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	waited = true
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("blocked writer did not resume after snapshot release")
	}
	if value, err := New(root).Get(account); err != nil || value != "later" {
		t.Fatalf("committed write failed after source snapshot: %q %v", value, err)
	}
}

func TestFileSnapshotRejectsUnsafeCallback(t *testing.T) {
	if err := WithExclusiveFileSnapshot("", func(*Store) error { return nil }); err == nil {
		t.Fatal("empty root accepted")
	}
	if err := WithExclusiveFileSnapshot(t.TempDir(), nil); err == nil {
		t.Fatal("nil callback accepted")
	}
	sentinel := errors.New("callback-error")
	if err := WithExclusiveFileSnapshot(t.TempDir(), func(*Store) error { return sentinel }); !errors.Is(err, sentinel) {
		t.Fatalf("callback error was suppressed: %v", err)
	}
}
