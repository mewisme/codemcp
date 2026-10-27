//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const helperPolicyVersion = worker.LinuxHelperPolicyVersion
const helperPolicyMaxBytes = worker.LinuxHelperPolicyMaxBytes
const helperPolicyFile = worker.LinuxHelperPolicyPath
const helperSocketDirectory = worker.LinuxHelperSocketDirectory
const helperReplayDirectory = worker.LinuxHelperReplayDirectory

var errHelperPolicy = worker.ErrHelperPolicy

type helperPolicy = worker.LinuxHelperPolicy

func runHelper(ctx context.Context, filename string, serve bool) error {
	if ctx == nil || ctx.Err() != nil || filename != helperPolicyFile {
		return errHelperPolicy
	}
	data, err := readRootFile(filename, helperPolicyMaxBytes, false)
	if err != nil {
		return err
	}
	defer clear(data)
	policy, err := decodeHelperPolicy(data)
	if err != nil {
		return err
	}
	if !serve {
		_, err = fmt.Fprintln(os.Stdout, "WORKER_HELPER_POLICY_VALIDATED; NATIVE_NOT_READY")
		return err
	}
	return serveWorkerHelper(ctx, policy)
}

func decodeHelperPolicy(data []byte) (helperPolicy, error) {
	return worker.DecodeLinuxHelperPolicy(data)
}

func canonicalHelperPath(path string) bool {
	return filepath.IsAbs(path) && path != "/" && filepath.Clean(path) == path && !strings.ContainsRune(path, 0)
}

func validHelperPolicy(p helperPolicy) bool { return p.Validate() == nil }

func readRootFile(path string, maximum int, binaryKey bool) ([]byte, error) {
	if os.Getuid() != 0 || os.Geteuid() != 0 || !canonicalHelperPath(path) || maximum <= 0 {
		return nil, errHelperPolicy
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) < 2 {
		return nil, errHelperPolicy
	}
	parent, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, errHelperPolicy
	}
	defer func() { _ = unix.Close(parent) }()
	for i, part := range parts[:len(parts)-1] {
		var st unix.Stat_t
		if part == "" || part == "." || part == ".." || unix.Fstat(parent, &st) != nil ||
			st.Uid != 0 || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0022 != 0 {
			return nil, errHelperPolicy
		}
		next, err := unix.Openat(parent, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return nil, errHelperPolicy
		}
		if unix.Fstat(next, &st) != nil || st.Uid != 0 || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
			st.Mode&0022 != 0 || (i == len(parts)-2 && st.Mode&07777 != 0700) {
			_ = unix.Close(next)
			return nil, errHelperPolicy
		}
		_ = unix.Close(parent)
		parent = next
	}
	fd, err := unix.Openat(parent, parts[len(parts)-1], unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, errHelperPolicy
	}
	f := os.NewFile(uintptr(fd), "protected-helper-file")
	defer f.Close()
	var before, after, linked unix.Stat_t
	if unix.Fstat(fd, &before) != nil || before.Mode&unix.S_IFMT != unix.S_IFREG ||
		before.Uid != 0 || before.Gid != 0 || before.Mode&07777 != 0400 || before.Nlink != 1 ||
		before.Size <= 0 || int64(maximum) < before.Size || binaryKey && before.Size != 32 {
		return nil, errHelperPolicy
	}
	var fs unix.Statfs_t
	if unix.Fstatfs(fd, &fs) != nil || !trustedRootFilesystem(uint32(fs.Type)) {
		return nil, errHelperPolicy
	}
	data, err := io.ReadAll(io.LimitReader(f, int64(maximum)+1))
	if err != nil || len(data) != int(before.Size) {
		clear(data)
		return nil, errHelperPolicy
	}
	if unix.Fstat(fd, &after) != nil || unix.Fstatat(parent, parts[len(parts)-1], &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		before.Dev != after.Dev || before.Ino != after.Ino || before.Mtim != after.Mtim ||
		before.Dev != linked.Dev || before.Ino != linked.Ino || before.Mode != linked.Mode || before.Uid != linked.Uid || before.Gid != linked.Gid {
		clear(data)
		return nil, errHelperPolicy
	}
	return data, nil
}

func trustedRootFilesystem(kind uint32) bool {
	switch kind {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

// Operator readiness is not inferred from a successfully parsed policy.
// A service run requires independently provisioned root-owned key, replay journal and Unix transport resources.
func serveWorkerHelper(ctx context.Context, policy helperPolicy) error {
	if ctx == nil || ctx.Err() != nil || !validHelperPolicy(policy) {
		return errHelperPolicy
	}
	if err := verifyRootHelperRuntime(); err != nil {
		return err
	}
	authority, err := worker.NewLinuxPrivilegedAuthority(policy.Config)
	if err != nil {
		return err
	}
	store, err := worker.NewRootHelperNonceStore(policy.NonceDir)
	if err != nil {
		return err
	}
	key, err := readRootFile(policy.KeyFile, 32, true)
	if err != nil {
		return err
	}
	grants, err := worker.NewRootHelperGrantAuthority(key, policy.Config.BrokerUID, policy.Config.ControllerUID, store)
	clear(key)
	if err != nil {
		return err
	}
	server, err := worker.NewLinuxHelperServer(policy.Config, authority, grants)
	if err != nil {
		return err
	}
	if policy.Process == nil {
		return server.ListenAndServe(ctx, policy.Socket)
	}
	supervisor, err := worker.NewLinuxProcessSupervisor(ctx, authority, grants, *policy.Process)
	if err != nil {
		return err
	}
	serveErr := server.ListenAndServe(ctx, policy.Socket)
	cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return errors.Join(serveErr, supervisor.Close(cleanup))
}
