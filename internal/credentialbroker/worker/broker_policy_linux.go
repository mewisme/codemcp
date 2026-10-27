//go:build linux

package worker

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var ErrBrokerPolicy = errors.New("protected broker: operator-rooted service policy is invalid")

func DecodeLinuxBrokerPolicy(data []byte) (LinuxBrokerPolicy, error) {
	var p LinuxBrokerPolicy
	if len(data) == 0 || len(data) > LinuxBrokerPolicyMaxBytes || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return p, ErrBrokerPolicy
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if rejectDuplicateHelperKeys(check, 0) != nil {
		return p, ErrBrokerPolicy
	}
	var extra any
	if err := check.Decode(&extra); !errors.Is(err, io.EOF) {
		return p, ErrBrokerPolicy
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&p) != nil || p.Validate() != nil {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	return p, nil
}

func (p LinuxBrokerPolicy) Endpoint() credentialbroker.Config {
	return credentialbroker.Config{SocketPath: p.Socket, BrokerUID: int(p.BrokerUID),
		ControllerUID: int(p.ControllerUID), SocketGID: int(p.SocketGID)}
}

func (p LinuxBrokerPolicy) Validate() error {
	if p.Version != LinuxBrokerPolicyVersion || p.BrokerUID == p.ControllerUID ||
		!canonicalPath(p.Socket) || !strings.HasPrefix(p.Socket, "/run/codemcp/") ||
		filepath.Dir(p.Socket) == "/run/codemcp" || len(p.Socket) > 100 {
		return ErrBrokerPolicy
	}
	for _, id := range []uint32{p.BrokerUID, p.ControllerUID, p.SocketGID} {
		if id == 0 || id == ^uint32(0) {
			return ErrBrokerPolicy
		}
	}
	if p.Worker == nil {
		return nil
	}
	w := p.Worker
	c := w.Config
	if c.BrokerUID != p.BrokerUID || c.ControllerUID != p.ControllerUID ||
		c.BrokerGID == c.ControllerGID || c.BrokerGID == p.SocketGID || c.ControllerGID == p.SocketGID ||
		validateConfigPaths(c) != nil || c.LeaseDir == "" || len(c.OperatorConfigRoots) > 32 ||
		!canonicalPath(w.HelperSocket) || filepath.Dir(w.HelperSocket) != LinuxHelperSocketDirectory ||
		len(w.HelperSocket) > 100 || !canonicalPath(w.GrantKeyFile) ||
		!canonicalPath(w.NonceDir) || !strings.HasPrefix(w.NonceDir, "/var/lib/codemcp/") ||
		(w.SupervisorID != "" && (len(w.SupervisorID) != 64 ||
			strings.Trim(w.SupervisorID, "0123456789abcdef") != "" || len(p.Socket) > 92)) {
		return ErrBrokerPolicy
	}
	for _, id := range []uint32{c.BrokerGID, c.ControllerGID} {
		if id == 0 || id == ^uint32(0) {
			return ErrBrokerPolicy
		}
	}
	paths := []string{w.GrantKeyFile, w.NonceDir, c.LeaseDir, c.StagingParent,
		filepath.Dir(w.HelperSocket), filepath.Dir(p.Socket), filepath.Dir(LinuxBrokerPolicyPath),
		filepath.Dir(LinuxHelperPolicyPath)}
	paths = append(paths, c.OperatorConfigRoots...)
	for i, path := range paths {
		if !canonicalPath(path) || path == "/" {
			return ErrBrokerPolicy
		}
		for _, other := range paths[i+1:] {
			if pathsOverlap(path, other) {
				return ErrBrokerPolicy
			}
		}
	}
	return nil
}

func ReadLinuxBrokerPolicy() (LinuxBrokerPolicy, error) {
	root, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	defer unix.Close(root)
	return readLinuxBrokerPolicyAt(root, strings.TrimPrefix(LinuxBrokerPolicyPath, "/"), 0, 0)
}

func readLinuxBrokerPolicyAt(root int, path string, uid, gid uint32) (LinuxBrokerPolicy, error) {
	parent, err := unix.FcntlInt(uintptr(root), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	defer func() { _ = unix.Close(parent) }()
	parts := strings.Split(path, "/")
	for _, part := range parts[:len(parts)-1] {
		var st unix.Stat_t
		if part == "" || part == "." || part == ".." || unix.Fstat(parent, &st) != nil ||
			st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Uid != uid || st.Gid != gid || st.Mode&0022 != 0 {
			return LinuxBrokerPolicy{}, ErrBrokerPolicy
		}
		next, err := unix.Openat(parent, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return LinuxBrokerPolicy{}, ErrBrokerPolicy
		}
		unix.Close(parent)
		parent = next
	}
	name := parts[len(parts)-1]
	var dir unix.Stat_t
	if name == "" || name == "." || name == ".." || unix.Fstat(parent, &dir) != nil ||
		dir.Mode&unix.S_IFMT != unix.S_IFDIR || dir.Uid != uid || dir.Gid != gid || dir.Mode&0022 != 0 {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	file := os.NewFile(uintptr(fd), "protected-broker-policy")
	defer file.Close()
	var before, after, linked unix.Stat_t
	if unix.Fstat(fd, &before) != nil || before.Mode&unix.S_IFMT != unix.S_IFREG ||
		before.Uid != uid || before.Gid != gid || before.Mode&07777 != 0644 || before.Nlink != 1 ||
		before.Size <= 0 || before.Size > LinuxBrokerPolicyMaxBytes {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	var fs unix.Statfs_t
	if unix.Fstatfs(fd, &fs) != nil || !leaseFilesystemAllowed(int64(fs.Type)) {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	data, err := io.ReadAll(io.LimitReader(file, LinuxBrokerPolicyMaxBytes+1))
	if err != nil || len(data) != int(before.Size) || unix.Fstat(fd, &after) != nil ||
		unix.Fstatat(parent, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!sameLeaseFile(&before, &after) || !sameLeaseFile(&before, &linked) ||
		before.Size != after.Size || before.Size != linked.Size ||
		before.Mtim != after.Mtim || before.Mtim != linked.Mtim || before.Ctim != after.Ctim || before.Ctim != linked.Ctim {
		return LinuxBrokerPolicy{}, ErrBrokerPolicy
	}
	return DecodeLinuxBrokerPolicy(data)
}
