//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const helperPolicyVersion = 1
const helperPolicyMaxBytes = 16 << 10
const helperPolicyDirectory = "/etc/codemcp/worker-helper"
const helperPolicyFile = helperPolicyDirectory + "/service.json"
const helperSocketDirectory = "/run/codemcp/worker-helper"
const helperReplayDirectory = "/var/lib/codemcp/worker-helper-replay"

var errHelperPolicy = errors.New("worker helper: operator-rooted private configuration is not verified")

// This policy is installed out of band by an operator. It is not a grant and
// must not be read from an untrusted workspace, environment or worker process.
type helperPolicy struct {
	Version  int           `json:"version"`
	Config   worker.Config `json:"worker"`
	Socket   string        `json:"socket"`
	KeyFile  string        `json:"key_file"`
	NonceDir string        `json:"nonce_dir"`
}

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
	return serveReadOnlyHelper(ctx, policy)
}

func decodeHelperPolicy(data []byte) (helperPolicy, error) {
	var p helperPolicy
	if len(data) == 0 || len(data) > helperPolicyMaxBytes || bytes.IndexByte(data, 0) != -1 {
		return p, errHelperPolicy
	}
	first := json.NewDecoder(bytes.NewReader(data))
	if err := uniqueJSONKeys(first, 0); err != nil {
		return p, errHelperPolicy
	}
	var extra any
	if err := first.Decode(&extra); !errors.Is(err, io.EOF) {
		return p, errHelperPolicy
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil || !validHelperPolicy(p) {
		return helperPolicy{}, errHelperPolicy
	}
	return p, nil
}

func uniqueJSONKeys(dec *json.Decoder, depth int) error {
	if depth > 20 {
		return errHelperPolicy
	}
	v, err := dec.Token()
	if err != nil {
		return errHelperPolicy
	}
	delim, ok := v.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]bool)
		for dec.More() {
			item, err := dec.Token()
			name, ok := item.(string)
			if err != nil || !ok || seen[strings.ToLower(name)] {
				return errHelperPolicy
			}
			seen[strings.ToLower(name)] = true
			if err := uniqueJSONKeys(dec, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for dec.More() {
			if err := uniqueJSONKeys(dec, depth+1); err != nil {
				return err
			}
		}
	default:
		return errHelperPolicy
	}
	v, err = dec.Token()
	if err != nil || (delim == '{' && v != json.Delim('}')) || (delim == '[' && v != json.Delim(']')) {
		return errHelperPolicy
	}
	return nil
}

func canonicalHelperPath(path string) bool {
	return filepath.IsAbs(path) && path != "/" && filepath.Clean(path) == path && !strings.ContainsRune(path, 0)
}

func helperPathsOverlap(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func validHelperPolicy(p helperPolicy) bool {
	if p.Version != helperPolicyVersion || p.Config.BrokerUID == 0 || p.Config.ControllerUID == 0 ||
		p.Config.BrokerUID == p.Config.ControllerUID || p.Config.BrokerGID == 0 || p.Config.ControllerGID == 0 ||
		p.Config.BrokerGID == p.Config.ControllerGID ||
		!canonicalHelperPath(p.Socket) || filepath.Dir(p.Socket) != helperSocketDirectory ||
		!canonicalHelperPath(p.KeyFile) || !strings.HasPrefix(p.KeyFile, "/etc/codemcp/worker-helper-key/") ||
		p.NonceDir != helperReplayDirectory ||
		!canonicalHelperPath(p.Config.StagingParent) || !canonicalHelperPath(p.Config.LeaseDir) ||
		len(p.Config.OperatorConfigRoots) == 0 || len(p.Config.OperatorConfigRoots) > 32 {
		return false
	}
	paths := []string{p.Socket, p.KeyFile, p.NonceDir, p.Config.StagingParent, p.Config.LeaseDir}
	for _, root := range p.Config.OperatorConfigRoots {
		if !canonicalHelperPath(root) {
			return false
		}
		paths = append(paths, root)
	}
	for i, path := range paths {
		for _, next := range paths[i+1:] {
			if helperPathsOverlap(path, next) {
				return false
			}
		}
	}
	return true
}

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
// A service run is restricted to read-only worker.verify with independently
// provisioned root-owned key, replay journal and Unix transport resources.
func serveReadOnlyHelper(ctx context.Context, policy helperPolicy) error {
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
	listener, err := worker.NewLinuxHelperListener(policy.Socket, policy.Config.BrokerGID)
	if err != nil {
		return err
	}
	return server.ServeListener(ctx, listener, policy.Socket)
}
