//go:build darwin

package worker

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestDarwinWorkerDirectoryAllowsAPFSLinkCounts(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	st := unix.Stat_t{Mode: unix.S_IFDIR | 0700, Uid: 1003, Gid: 1003, Nlink: 1}
	if !privateWorkerDirectory(&st, 1003, 1003) {
		t.Fatal("private directory on APFS rejected")
	}
	st.Nlink = 0
	if privateWorkerDirectory(&st, 1003, 1003) {
		t.Fatal("unlinked worker directory accepted")
	}
}

func TestDarwinWorkerDescriptorRejectsAdditionalACLGrants(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(path, workerDirectoryOpenFlags(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if err := workerStorageTrusted(fd); err != nil {
		t.Fatalf("private fixture descriptor rejected: %v", err)
	}
	if _, err := unix.Read(fd, make([]byte, 1)); !errors.Is(err, unix.EBADF) {
		t.Fatalf("metadata descriptor has content-read rights: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/chmod", "+a", "everyone allow read", path)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C", "LC_ALL=C"}
	if err := cmd.Run(); err != nil {
		t.Fatalf("install synthetic fixture ACL: %v", err)
	}
	if err := workerStorageTrusted(fd); err == nil {
		t.Fatal("named ACL grant bypassed private mode bits")
	}
}
