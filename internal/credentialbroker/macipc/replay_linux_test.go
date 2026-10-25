//go:build linux

package macipc

import (
	"context"
	"errors"
	"os"
	"testing"
)

func TestSyntheticUnprivilegedReplayStoreCannotAuthorize(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() == 0 {
		t.Skip("negative unprivileged fixture requires non-root principal")
	}
	invalidDirectories := []struct {
		uid  uint32
		mode uint32
	}{
		{uint32(os.Geteuid()), posixDir | 0700},
		{0, posixDir | 0777},
		{0, posixDir | 0750},
		{0, posixFile | 0700},
		{0, 0120000 | 0700},
	}
	for _, tc := range invalidDirectories {
		if trustedReplayDirectory(tc.uid, tc.mode) {
			t.Fatalf("accepted synthetic untrusted directory mode %#o", tc.mode)
		}
	}
	invalidMarkers := []struct {
		uid   uint32
		mode  uint32
		links uint64
		size  int64
	}{
		{uint32(os.Geteuid()), posixFile | 0600, 1, 0},
		{0, posixFile | 0644, 1, 0},
		{0, posixFile | 0600, 2, 0},
		{0, posixFile | 0600, 1, 1},
		{0, 0120000 | 0600, 1, 0},
	}
	for _, tc := range invalidMarkers {
		if trustedReplayFile(tc.uid, tc.mode, tc.links, tc.size) {
			t.Fatalf("accepted synthetic untrusted marker mode %#o", tc.mode)
		}
	}
	if !trustedReplayDirectory(0, posixDir|0700) || !trustedReplayFile(0, posixFile|0600, 1, 0) {
		t.Fatal("trusted fixture layout rejected")
	}
	if _, err := NewServer(context.Background(), Config{ReplayDir: t.TempDir()}); !errors.Is(err, ErrUnsupported) {
		t.Fatal("non-Darwin helper accepted synthetic fixture")
	}
}
