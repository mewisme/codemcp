//go:build darwin

package darwinprovision

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/macipc"
)

const (
	approvalDir    = "/Library/Application Support/CodeMCP/provision-approvals"
	transactionDir = "/Library/Application Support/CodeMCP/provision-transactions"
	manifestDir    = "/Library/Application Support/CodeMCP/provision-manifests"
)

type CommandRunner interface {
	Run(context.Context, string, ...string) ([]byte, error)
}

type SystemCommands struct{}

func (SystemCommands) Run(ctx context.Context, binary string, args ...string) ([]byte, error) {
	switch binary {
	case "/usr/bin/dscl", "/usr/bin/id", "/usr/bin/codesign", "/bin/launchctl", "/bin/ls", "/bin/ps":
	default:
		return nil, ErrUnsafe
	}
	if ctx == nil || ctx.Err() != nil {
		return nil, ErrUnsafe
	}
	run, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(run, binary, args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=/var/root", "LANG=C"}
	var out limitedOutput
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	return out.data, nil
}

type limitedOutput struct{ data []byte }

func (b *limitedOutput) Write(p []byte) (int, error) {
	if len(p) > 65536-len(b.data) {
		return 0, ErrUnsafe
	}
	b.data = append(b.data, p...)
	return len(p), nil
}

func privileged() bool {
	return os.Getuid() == 0 && os.Geteuid() == 0 && os.Getgid() == 0 && os.Getegid() == 0
}

func nativeCommands(commands CommandRunner) bool {
	switch commands.(type) {
	case SystemCommands, *SystemCommands:
		return true
	default:
		return false
	}
}

func safeACL(ctx context.Context, commands CommandRunner, path string) error {
	data, err := commands.Run(ctx, "/bin/ls", "-lde", path)
	if err != nil || len(data) == 0 || len(data) > 8192 {
		return ErrUnsafe
	}
	// macOS ls marks an extended ACL with '+' in the mode field.
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 1 || len(strings.Fields(lines[0])) < 2 {
		return ErrUnsafe
	}
	mode := strings.Fields(lines[0])[0]
	if len(mode) < 10 || strings.Contains(mode, "+") || mode[0] != 'd' && mode[0] != '-' {
		return ErrUnsafe
	}
	return nil
}

func openDir(ctx context.Context, commands CommandRunner, name string, private bool) (int, error) {
	if !filepath.IsAbs(name) || filepath.Clean(name) != name {
		return -1, ErrUnsafe
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrUnsafe
	}
	current := "/"
	var root unix.Stat_t
	if unix.Fstat(fd, &root) != nil || root.Mode&unix.S_IFMT != unix.S_IFDIR || root.Uid != 0 ||
		root.Gid != 0 || root.Mode&0022 != 0 || safeACL(ctx, commands, current) != nil {
		unix.Close(fd)
		return -1, ErrUnsafe
	}
	for _, part := range strings.Split(strings.TrimPrefix(name, "/"), "/") {
		if part == "" || part == "." || part == ".." {
			unix.Close(fd)
			return -1, ErrUnsafe
		}
		next, e := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if e != nil {
			unix.Close(fd)
			return -1, ErrUnsafe
		}
		current = filepath.Join(current, part)
		var s unix.Stat_t
		if unix.Fstat(next, &s) != nil || s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Uid != 0 ||
			s.Gid != 0 || s.Mode&0022 != 0 || pinnedACL(ctx, commands, fd, part, next, current) != nil {
			unix.Close(next)
			unix.Close(fd)
			return -1, ErrUnsafe
		}
		unix.Close(fd)
		fd = next
	}
	var s unix.Stat_t
	if unix.Fstat(fd, &s) != nil || s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Uid != 0 || s.Gid != 0 || s.Mode&0022 != 0 ||
		private && s.Mode&07777 != 0700 {
		unix.Close(fd)
		return -1, ErrUnsafe
	}
	return fd, nil
}

func pinnedACL(ctx context.Context, commands CommandRunner, dirfd int, name string, filefd int, path string) error {
	var before, linked, after unix.Stat_t
	if unix.Fstat(filefd, &before) != nil || unix.Fstatat(dirfd, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!sameStat(before, linked) || safeACL(ctx, commands, path) != nil ||
		unix.Fstatat(dirfd, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		unix.Fstat(filefd, &after) != nil || !sameStat(before, linked) || !sameStat(before, after) {
		return ErrUnsafe
	}
	return nil
}

func readPinned(fd int, name string, max int) ([]byte, unix.Stat_t, error) {
	var st unix.Stat_t
	if filepath.Base(name) != name || name == "." || name == ".." {
		return nil, st, ErrUnsafe
	}
	filefd, err := unix.Openat(fd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, st, err
	}
	file := os.NewFile(uintptr(filefd), name)
	defer file.Close()
	if unix.Fstat(filefd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Uid != 0 || st.Gid != 0 ||
		st.Nlink != 1 || st.Mode&0022 != 0 || st.Size <= 0 || st.Size > int64(max) {
		return nil, st, ErrUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(file, int64(max)+1))
	if err != nil || len(data) != int(st.Size) {
		return nil, st, ErrUnsafe
	}
	var current, opened unix.Stat_t
	if unix.Fstat(filefd, &opened) != nil || !sameStat(st, opened) || opened.Size != st.Size ||
		unix.Fstatat(fd, name, &current, unix.AT_SYMLINK_NOFOLLOW) != nil || !sameStat(st, current) || current.Size != st.Size {
		return nil, st, ErrUnsafe
	}
	return data, st, nil
}

func sameStat(a, b unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Ctim == b.Ctim && a.Mode == b.Mode &&
		a.Uid == b.Uid && a.Gid == b.Gid && a.Nlink == b.Nlink && a.Mtim == b.Mtim
}

func createPinned(fd int, name string, data []byte, mode uint32) error {
	if len(data) == 0 || len(data) > 32768 || name == "" || filepath.Base(name) != name || strings.HasPrefix(name, "..") {
		return ErrUnsafe
	}
	child, err := unix.Openat(fd, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return ErrUnsafe
	}
	f := os.NewFile(uintptr(child), name)
	_, err = f.Write(data)
	if err == nil {
		err = f.Chown(0, 0)
	}
	if err == nil {
		err = f.Chmod(os.FileMode(mode))
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return unix.Fsync(fd)
}

func filenameFor(r Resource) string {
	hash := sha256.Sum256([]byte(string(r.Kind) + "\x00" + r.Name))
	return hex.EncodeToString(hash[:])
}

type stamp struct {
	Kind      Kind   `json:"kind"`
	Name      string `json:"name"`
	UID       uint32 `json:"uid"`
	GID       uint32 `json:"gid"`
	Digest    string `json:"digest"`
	Dev       int32  `json:"dev"`
	Ino       uint64 `json:"ino"`
	CtimeSec  int64  `json:"ctime_sec"`
	CtimeNsec int64  `json:"ctime_nsec"`
}

type SystemHost struct {
	Commands    CommandRunner
	mu          sync.Mutex
	journal     *os.File
	journalName string
	journalFD   int
	brokerUID   uint32
	config      Config
	proposal    Proposal
	rollback    bool
	mutated     map[string]bool
}

func NewSystemHost(commands CommandRunner) *SystemHost {
	if commands == nil {
		commands = SystemCommands{}
	}
	return &SystemHost{Commands: commands, journalFD: -1}
}

func (h *SystemHost) inspectAccount(ctx context.Context, r Resource) (Observation, error) {
	var o Observation
	users, err := h.Commands.Run(ctx, "/usr/bin/dscl", ".", "-list", "/Users", "UniqueID")
	if err != nil {
		return o, ErrUnsafe
	}
	groups, err := h.Commands.Run(ctx, "/usr/bin/dscl", ".", "-list", "/Groups", "PrimaryGroupID")
	if err != nil {
		return o, ErrUnsafe
	}
	parse := func(data []byte, name string, id uint32) (bool, error) {
		found := false
		for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
			fields := strings.Fields(line)
			if len(fields) != 2 {
				return false, ErrUnsafe
			}
			n, e := strconv.ParseInt(fields[1], 10, 32)
			if e != nil {
				return false, ErrUnsafe
			}
			if fields[0] == name && n == int64(id) {
				if found {
					return false, ErrUnsafe
				}
				found = true
				continue
			}
			if fields[0] == name || n == int64(id) {
				return false, ErrUnsafe
			}
		}
		return found, nil
	}
	u, e := parse(users, r.Name, r.UID)
	if e != nil {
		return o, e
	}
	g, e := parse(groups, r.Name, r.GID)
	if e != nil {
		return o, e
	}
	if u != g {
		return o, ErrUnsafe
	}
	o.Exists = u
	o.UID = r.UID
	o.GID = r.GID
	if !o.Exists {
		marker, e := h.ownedStamp(ctx, r, nil)
		if e != nil || marker {
			return o, ErrUnsafe
		}
		return o, nil
	}
	data, e := h.Commands.Run(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+r.Name)
	if e != nil {
		return o, ErrUnsafe
	}
	attrs := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		key, value, ok := strings.Cut(line, ": ")
		if ok && (key == "UniqueID" || key == "PrimaryGroupID" || key == "NFSHomeDirectory" || key == "UserShell") {
			if _, duplicate := attrs[key]; duplicate {
				return o, ErrUnsafe
			}
			attrs[key] = value
		}
	}
	if attrs["UniqueID"] != strconv.FormatUint(uint64(r.UID), 10) || attrs["PrimaryGroupID"] != strconv.FormatUint(uint64(r.GID), 10) ||
		attrs["NFSHomeDirectory"] != "/var/empty" || attrs["UserShell"] != "/usr/bin/false" {
		return o, ErrUnsafe
	}
	group, e := h.Commands.Run(ctx, "/usr/bin/dscl", ".", "-read", "/Groups/"+r.Name)
	if e != nil || !validPrivateGroupRecord(group, r) {
		return o, ErrUnsafe
	}
	if e := h.checkMembership(ctx, r); e != nil {
		return o, e
	}
	owned, e := h.ownedStamp(ctx, r, nil)
	if e != nil {
		return o, e
	}
	o.Owned = owned
	return o, nil
}

func (h *SystemHost) checkMembership(ctx context.Context, r Resource) error {
	if verifyControllerGroupIsolation(ctx, h.Commands, h.config) != nil {
		return ErrUnsafe
	}
	out, err := h.Commands.Run(ctx, "/usr/bin/id", "-G", r.Name)
	if err != nil || len(out) == 0 {
		return ErrUnsafe
	}
	seenPrimary := false
	for _, text := range strings.Fields(string(out)) {
		gid, err := strconv.ParseUint(text, 10, 32)
		if err != nil || gid == 0 || gid == 80 || gid == uint64(h.config.Controller.GID) {
			return ErrUnsafe
		}
		if gid == uint64(h.config.Broker.GID) && r.Name != BrokerName ||
			gid == uint64(h.config.Worker.GID) && r.Name != WorkerName {
			return ErrUnsafe
		}
		if gid != uint64(r.GID) || seenPrimary {
			return ErrUnsafe
		}
		if gid == uint64(r.GID) {
			seenPrimary = true
		}
	}
	if !seenPrimary {
		return ErrUnsafe
	}
	out, err = h.Commands.Run(ctx, "/usr/bin/dscl", ".", "-list", "/Users", "PrimaryGroupID")
	if err != nil {
		return ErrUnsafe
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			return ErrUnsafe
		}
		gid, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return ErrUnsafe
		}
		if gid == int64(r.GID) && fields[0] != r.Name {
			return ErrUnsafe
		}
	}
	return nil
}

func (h *SystemHost) ownedStamp(ctx context.Context, r Resource, st *unix.Stat_t) (bool, error) {
	fd, err := openDir(ctx, h.Commands, manifestDir, true)
	if err != nil {
		return false, err
	}
	defer unix.Close(fd)
	data, info, err := readPinned(fd, filenameFor(r), 4096)
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil || info.Mode&07777 != 0600 ||
		pinnedFileACL(ctx, h.Commands, fd, filenameFor(r), filepath.Join(manifestDir, filenameFor(r)), info) != nil {
		return false, ErrUnsafe
	}
	var s stamp
	if json.Unmarshal(data, &s) != nil || s.Kind != r.Kind || s.Name != r.Name ||
		s.UID != r.UID || s.GID != r.GID || s.Digest != r.Digest {
		return false, ErrUnsafe
	}
	if st != nil && (s.Dev != st.Dev || s.Ino != st.Ino || s.CtimeSec != st.Ctim.Sec || s.CtimeNsec != st.Ctim.Nsec) {
		return false, ErrUnsafe
	}
	return true, nil
}

func pinnedFileACL(ctx context.Context, commands CommandRunner, dirfd int, name, path string, expected unix.Stat_t) error {
	filefd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return ErrUnsafe
	}
	defer unix.Close(filefd)
	var current unix.Stat_t
	if unix.Fstat(filefd, &current) != nil || !sameStat(current, expected) || current.Size != expected.Size {
		return ErrUnsafe
	}
	return pinnedACL(ctx, commands, dirfd, name, filefd, path)
}

func (h *SystemHost) Inspect(ctx context.Context, r Resource) (Observation, error) {
	if !privileged() || ctx == nil || ctx.Err() != nil {
		return Observation{}, ErrAuthority
	}
	if r.Kind == Account {
		if r.Name != BrokerName && r.Name != WorkerName {
			return Observation{}, ErrUnsafe
		}
		return h.inspectAccount(ctx, r)
	}
	if r.Kind != Plist || r.Name != BrokerPlist && r.Name != HelperPlist {
		return Observation{}, ErrUnsafe
	}
	fd, err := openDir(ctx, h.Commands, filepath.Dir(r.Name), false)
	if err != nil {
		return Observation{}, err
	}
	defer unix.Close(fd)
	data, st, err := readPinned(fd, filepath.Base(r.Name), 32768)
	if errors.Is(err, unix.ENOENT) {
		marker, e := h.ownedStamp(ctx, r, nil)
		if e != nil || marker {
			return Observation{}, ErrUnsafe
		}
		return Observation{}, nil
	}
	if err != nil || st.Mode&07777 != 0644 ||
		pinnedFileACL(ctx, h.Commands, fd, filepath.Base(r.Name), r.Name, st) != nil {
		return Observation{}, ErrUnsafe
	}
	sum := sha256.Sum256(data)
	o := Observation{Exists: true, Digest: hex.EncodeToString(sum[:])}
	o.Owned, err = h.ownedStamp(ctx, r, &st)
	if err != nil {
		return Observation{}, err
	}
	return o, nil
}

func (h *SystemHost) writeStamp(ctx context.Context, r Resource, st *unix.Stat_t) error {
	fd, err := openDir(ctx, h.Commands, manifestDir, true)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	s := stamp{Kind: r.Kind, Name: r.Name, UID: r.UID, GID: r.GID, Digest: r.Digest}
	if st != nil {
		s.Dev = st.Dev
		s.Ino = st.Ino
		s.CtimeSec = st.Ctim.Sec
		s.CtimeNsec = st.Ctim.Nsec
	}
	data, _ := json.Marshal(s)
	return createPinned(fd, filenameFor(r), data, 0600)
}

func (h *SystemHost) deleteStamp(ctx context.Context, r Resource) error {
	fd, err := openDir(ctx, h.Commands, manifestDir, true)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	_, st, err := readPinned(fd, filenameFor(r), 4096)
	if err != nil || st.Mode&07777 != 0600 ||
		pinnedFileACL(ctx, h.Commands, fd, filenameFor(r), filepath.Join(manifestDir, filenameFor(r)), st) != nil {
		return ErrUnsafe
	}
	if unix.Unlinkat(fd, filenameFor(r), 0) != nil {
		return ErrUnsafe
	}
	return unix.Fsync(fd)
}

func (h *SystemHost) dscl(ctx context.Context, args ...string) error {
	_, err := h.Commands.Run(ctx, "/usr/bin/dscl", append([]string{"."}, args...)...)
	if err != nil {
		return fmt.Errorf("%w: DirectoryService command denied: %v", ErrUnsafe, err)
	}
	return nil
}

func verifyController(ctx context.Context, commands CommandRunner, id Identity) error {
	if id.Name == "" || id.UID == 0 || id.GID == 0 || strings.ContainsAny(id.Name, "/:\\ \t\r\n") {
		return ErrUnsafe
	}
	data, err := commands.Run(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+id.Name, "UniqueID", "PrimaryGroupID")
	if err != nil {
		return ErrUnsafe
	}
	attrs := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		key, value, ok := strings.Cut(line, ": ")
		if !ok || key != "UniqueID" && key != "PrimaryGroupID" || attrs[key] != "" {
			return ErrUnsafe
		}
		attrs[key] = value
	}
	if len(attrs) != 2 || attrs["UniqueID"] != strconv.FormatUint(uint64(id.UID), 10) ||
		attrs["PrimaryGroupID"] != strconv.FormatUint(uint64(id.GID), 10) {
		return ErrUnsafe
	}
	all, err := commands.Run(ctx, "/usr/bin/dscl", ".", "-list", "/Users", "UniqueID")
	if err != nil {
		return ErrUnsafe
	}
	found := 0
	for _, line := range strings.Split(strings.TrimSpace(string(all)), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			return ErrUnsafe
		}
		uid, e := strconv.ParseInt(fields[1], 10, 64)
		if e != nil {
			return ErrUnsafe
		}
		if fields[0] == id.Name || uid == int64(id.UID) {
			if fields[0] != id.Name || uid != int64(id.UID) {
				return ErrUnsafe
			}
			found++
		}
	}
	if found != 1 {
		return ErrUnsafe
	}
	return nil
}

func (h *SystemHost) installAccount(ctx context.Context, r Resource) error {
	o, err := h.inspectAccount(ctx, r)
	if err != nil || o.Exists {
		return ErrUnsafe
	}
	group := "/Groups/" + r.Name
	user := "/Users/" + r.Name
	steps := [][]string{
		{"-create", group}, {"-create", group, "PrimaryGroupID", strconv.FormatUint(uint64(r.GID), 10)},
		{"-create", user}, {"-create", user, "UniqueID", strconv.FormatUint(uint64(r.UID), 10)},
		{"-create", user, "PrimaryGroupID", strconv.FormatUint(uint64(r.GID), 10)},
		{"-create", user, "NFSHomeDirectory", "/var/empty"},
		{"-create", user, "UserShell", "/usr/bin/false"},
		{"-create", user, "Password", "*"},
	}
	for _, step := range steps {
		if err = h.dscl(ctx, step...); err != nil {
			return err
		}
	}
	o, err = h.inspectAccount(ctx, r)
	if err != nil || !o.Exists {
		return ErrUnsafe
	}
	return h.writeStamp(ctx, r, nil)
}

func (h *SystemHost) launch(ctx context.Context, op Operation, r Resource) error {
	if !h.admitted(op, r) && !(op == Uninstall && h.rollback && h.admitted(h.proposal.Operation, r)) ||
		r.Kind != Plist || r.Name != BrokerPlist && r.Name != HelperPlist {
		return ErrAuthority
	}
	path, signature, _, err := h.binaryFor(r)
	if err != nil || h.verifyBinary(ctx, path, signature) != nil {
		return ErrUnsafe
	}
	o, err := h.Inspect(ctx, r)
	if err != nil || !matching(r, o) {
		return ErrUnsafe
	}
	label := BrokerLabel
	if r.Name == HelperPlist {
		label = HelperLabel
	}
	target := "system/" + label
	switch op {
	case Install, Repair:
		_, err := h.Commands.Run(ctx, "/bin/launchctl", "bootstrap", "system", r.Name)
		if err != nil {
			return ErrUnsafe
		}
		expectedUID, expectedGID := uint64(h.brokerUID), uint64(h.config.Broker.GID)
		if r.Name == HelperPlist {
			expectedUID, expectedGID = 0, 0
		}
		if h.checkLaunchedProcess(ctx, target, path, expectedUID, expectedGID) != nil || h.verifyBinary(ctx, path, signature) != nil {
			_, _ = h.Commands.Run(context.WithoutCancel(ctx), "/bin/launchctl", "bootout", target)
			return ErrUnsafe
		}
	case Uninstall:
		_, err := h.Commands.Run(ctx, "/bin/launchctl", "bootout", target)
		if err != nil {
			return ErrUnsafe
		}
	default:
		return ErrUnsafe
	}
	return nil
}

var launchPID = regexp.MustCompile(`(?m)^[ \t]{4}pid = ([0-9]+)[ \t]*$`)

func (h *SystemHost) launchedPID(ctx context.Context, target string) (int, error) {
	output, err := h.Commands.Run(ctx, "/bin/launchctl", "print", target)
	if err != nil {
		return 0, ErrUnsafe
	}
	pids := launchPID.FindAllSubmatch(output, -1)
	if len(pids) != 1 {
		return 0, ErrUnsafe
	}
	pid, err := strconv.Atoi(string(pids[0][1]))
	if err != nil || pid <= 1 {
		return 0, ErrUnsafe
	}
	return pid, nil
}

func (h *SystemHost) checkLaunchedProcess(ctx context.Context, target, path string, expectedUID, expectedGID uint64) error {
	pid, err := h.launchedPID(ctx, target)
	if err != nil {
		return ErrUnsafe
	}
	started, err := h.launchedStartTime(ctx, pid)
	if err != nil {
		return ErrUnsafe
	}
	for _, field := range []struct {
		key  string
		want uint64
	}{{"uid=", expectedUID}, {"euid=", expectedUID}, {"gid=", expectedGID}, {"egid=", expectedGID}} {
		output, err := h.Commands.Run(ctx, "/bin/ps", "-o", field.key, "-p", strconv.Itoa(pid))
		if err != nil {
			return ErrUnsafe
		}
		id, err := strconv.ParseUint(strings.TrimSpace(string(output)), 10, 32)
		if err != nil || id != field.want {
			return ErrUnsafe
		}
	}
	pathOutput, err := h.Commands.Run(ctx, "/bin/ps", "-o", "comm=", "-p", strconv.Itoa(pid))
	if err != nil || strings.TrimSpace(string(pathOutput)) != path {
		return ErrUnsafe
	}
	current, err := h.launchedPID(ctx, target)
	if err != nil || current != pid {
		return ErrUnsafe
	}
	verifiedStart, err := h.launchedStartTime(ctx, pid)
	if err != nil || verifiedStart != started {
		return ErrUnsafe
	}
	return nil
}

func (h *SystemHost) VerifyActivation(ctx context.Context, p Proposal) error {
	if ctx == nil || ctx.Err() != nil || !privileged() || h.journal == nil ||
		(p.Operation != Install && p.Operation != Repair) {
		return ErrUnsafe
	}
	want, err := Digest(h.proposal)
	if err != nil {
		return ErrUnsafe
	}
	actual, err := Digest(p)
	if err != nil || actual != want {
		return ErrUnsafe
	}
	if h.verifyBrokerPolicy(ctx, p.Config) != nil {
		return ErrUnsafe
	}
	for _, r := range p.Resources {
		o, err := h.Inspect(ctx, r)
		if err != nil || !matching(r, o) {
			return ErrUnsafe
		}
		if r.Kind != Plist {
			continue
		}
		path, signature, label, err := h.binaryFor(r)
		if err != nil || h.verifyBinary(ctx, path, signature) != nil {
			return ErrUnsafe
		}
		uid, gid := uint64(p.Config.Broker.UID), uint64(p.Config.Broker.GID)
		if r.Name == HelperPlist {
			uid, gid = 0, 0
		}
		if h.checkLaunchedProcess(ctx, "system/"+label, path, uid, gid) != nil {
			return ErrUnsafe
		}
	}
	return nil
}

func (h *SystemHost) launchedStartTime(ctx context.Context, pid int) (string, error) {
	out, err := h.Commands.Run(ctx, "/bin/ps", "-o", "lstart=", "-p", strconv.Itoa(pid))
	if err != nil {
		return "", ErrUnsafe
	}
	started := strings.TrimSpace(string(out))
	if _, err := time.Parse("Mon Jan _2 15:04:05 2006", started); err != nil {
		return "", ErrUnsafe
	}
	return started, nil
}

func (h *SystemHost) binaryFor(r Resource) (string, BinarySignature, string, error) {
	switch r.Name {
	case BrokerPlist:
		return BrokerExecutable, h.config.BrokerBinary, BrokerLabel, nil
	case HelperPlist:
		return HelperExecutable, h.config.HelperBinary, HelperLabel, nil
	default:
		return "", BinarySignature{}, "", ErrUnsafe
	}
}

func signingRequirement(identifier, teamID string) string {
	return `identifier "` + identifier + `" and anchor apple generic and certificate leaf[subject.OU] = "` + teamID + `"`
}

func (h *SystemHost) verifyBinary(ctx context.Context, path string, signature BinarySignature) error {
	identifier := ""
	switch path {
	case BrokerExecutable:
		identifier = BrokerLabel
	case HelperExecutable:
		identifier = HelperLabel
	default:
		return ErrUnsafe
	}
	if !signature.valid() || ctx == nil || ctx.Err() != nil {
		return ErrUnsafe
	}
	fd, err := openDir(ctx, h.Commands, filepath.Dir(path), false)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var info unix.Stat_t
	name := filepath.Base(path)
	f, e := unix.Openat(fd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if e != nil {
		return ErrUnsafe
	}
	file := os.NewFile(uintptr(f), "verified-binary")
	defer file.Close()
	if unix.Fstat(f, &info) != nil || info.Mode&unix.S_IFMT != unix.S_IFREG || info.Uid != 0 ||
		info.Gid != 0 || info.Mode&07777 != 0755 || info.Nlink != 1 || info.Size <= 0 || info.Size > 256<<20 ||
		pinnedACL(ctx, h.Commands, fd, name, f, path) != nil {
		return ErrUnsafe
	}
	hash := sha256.New()
	if size, err := io.Copy(hash, file); err != nil || size != info.Size ||
		hex.EncodeToString(hash.Sum(nil)) != signature.SHA256 {
		return ErrUnsafe
	}
	if _, err := h.Commands.Run(ctx, "/usr/bin/codesign", "--verify", "--strict", "--all-architectures", path); err != nil {
		return ErrUnsafe
	}
	if _, err := h.Commands.Run(ctx, "/usr/bin/codesign", "--verify", "--strict", "--test-requirement="+signingRequirement(identifier, signature.TeamID), path); err != nil {
		return ErrUnsafe
	}
	var current, opened unix.Stat_t
	if unix.Fstat(f, &opened) != nil || unix.Fstatat(fd, name, &current, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!sameStat(info, opened) || !sameStat(info, current) || info.Size != opened.Size || info.Size != current.Size {
		return ErrUnsafe
	}
	return nil
}

func (h *SystemHost) applyPlist(ctx context.Context, op Operation, r Resource) error {
	path, signature, _, err := h.binaryFor(r)
	if err != nil {
		return err
	}
	if err = h.verifyBinary(ctx, path, signature); err != nil {
		return err
	}
	fd, err := openDir(ctx, h.Commands, filepath.Dir(r.Name), false)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	o, err := h.Inspect(ctx, r)
	if err != nil {
		return err
	}
	if op != Uninstall && o.Exists {
		return ErrUnsafe
	}
	if op == Uninstall {
		if !matching(r, o) {
			return ErrUnsafe
		}
		if err = h.launch(ctx, op, r); err != nil {
			return err
		}
		if unix.Unlinkat(fd, filepath.Base(r.Name), 0) != nil {
			return ErrUnsafe
		}
		if unix.Fsync(fd) != nil {
			return ErrUnsafe
		}
		return h.deleteStamp(ctx, r)
	}
	contents := FixedPlists()[r.Name]
	if len(contents) == 0 {
		return ErrUnsafe
	}
	if err = createPinned(fd, filepath.Base(r.Name), contents, 0644); err != nil {
		return err
	}
	var st unix.Stat_t
	if unix.Fstatat(fd, filepath.Base(r.Name), &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
		return ErrUnsafe
	}
	if err = h.writeStamp(ctx, r, &st); err != nil {
		return err
	}
	return h.launch(ctx, op, r)
}

func (h *SystemHost) admitted(op Operation, r Resource) bool {
	if h.journal == nil || h.proposal.Operation != op {
		return false
	}
	for _, approved := range h.proposal.Resources {
		if approved == r {
			return true
		}
	}
	return false
}

func (h *SystemHost) Apply(ctx context.Context, op Operation, r Resource) error {
	if !privileged() || ctx == nil || ctx.Err() != nil || !h.admitted(op, r) || h.mutated == nil {
		return ErrAuthority
	}
	if err := h.applyResource(ctx, op, r); err != nil {
		return err
	}
	h.mutated[r.Name] = true
	return nil
}

func (h *SystemHost) applyResource(ctx context.Context, op Operation, r Resource) error {
	if r.Kind == Plist {
		return h.applyPlist(ctx, op, r)
	}
	if r.Kind != Account {
		return ErrUnsafe
	}
	if op == Install || op == Repair {
		return h.installAccount(ctx, r)
	}
	o, err := h.Inspect(ctx, r)
	if err != nil || !matching(r, o) {
		return ErrUnsafe
	}
	// Never remove accounts while processes still use their UID.
	out, err := h.Commands.Run(ctx, "/bin/ps", "-axo", "uid=")
	if err != nil {
		return ErrUnsafe
	}
	for _, line := range strings.Fields(string(out)) {
		if line == strconv.FormatUint(uint64(r.UID), 10) {
			return ErrUnsafe
		}
	}
	if err = h.dscl(ctx, "-delete", "/Users/"+r.Name); err != nil {
		return err
	}
	if err = h.dscl(ctx, "-delete", "/Groups/"+r.Name); err != nil {
		return err
	}
	return h.deleteStamp(ctx, r)
}

func (h *SystemHost) Undo(ctx context.Context, op Operation, r Resource) error {
	// Never recreate deleted identities or overwrite previous files automatically.
	if op == Uninstall || !privileged() || ctx == nil || ctx.Err() != nil || !h.admitted(op, r) || !h.mutated[r.Name] {
		return ErrUnsafe
	}
	o, err := h.Inspect(ctx, r)
	if err != nil || !matching(r, o) {
		return ErrUnsafe
	}
	h.rollback = true
	defer func() { h.rollback = false }()
	if err := h.applyResource(ctx, Uninstall, r); err != nil {
		return err
	}
	delete(h.mutated, r.Name)
	return nil
}

func (h *SystemHost) Begin(ctx context.Context, p Proposal, r Receipt) error {
	h.mu.Lock()
	if !privileged() || !nativeCommands(h.Commands) || h.journal != nil || !validReceipt(p, r, time.Now()) ||
		verifyController(ctx, h.Commands, p.Config.Controller) != nil ||
		verifyControllerGroupIsolation(ctx, h.Commands, p.Config) != nil ||
		spentReceipt(ctx, h.Commands, r) != nil {
		h.mu.Unlock()
		return ErrAuthority
	}
	if h.verifyBinary(ctx, BrokerExecutable, p.Config.BrokerBinary) != nil ||
		h.verifyBinary(ctx, HelperExecutable, p.Config.HelperBinary) != nil || h.verifyBrokerPolicy(ctx, p.Config) != nil {
		h.mu.Unlock()
		return ErrUnsafe
	}
	fd, err := openDir(ctx, h.Commands, transactionDir, true)
	if err != nil {
		h.mu.Unlock()
		return err
	}
	if err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		unix.Close(fd)
		h.mu.Unlock()
		return ErrUnsafe
	}
	names, err := readNames(fd)
	if err != nil {
		unix.Close(fd)
		h.mu.Unlock()
		return err
	}
	for _, name := range names {
		if strings.HasPrefix(name, "intent-") || name == "complete-"+r.Nonce {
			unix.Close(fd)
			h.mu.Unlock()
			return ErrUnsafe
		}
		if !strings.HasPrefix(name, "complete-") {
			unix.Close(fd)
			h.mu.Unlock()
			return ErrUnsafe
		}
	}
	name := "intent-" + r.Nonce
	data, _ := json.Marshal(struct {
		Proposal Proposal
		Receipt  Receipt
	}{p, r})
	if err = createPinned(fd, name, append(data, '\n'), 0600); err != nil {
		unix.Close(fd)
		h.mu.Unlock()
		return err
	}
	if safeACL(ctx, h.Commands, filepath.Join(transactionDir, name)) != nil {
		unix.Close(fd)
		h.mu.Unlock()
		return ErrUnsafe
	}
	jfd, err := unix.Openat(fd, name, unix.O_WRONLY|unix.O_APPEND|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		unix.Close(fd)
		h.mu.Unlock()
		return err
	}
	h.journal = os.NewFile(uintptr(jfd), "provision-journal")
	h.journalFD = fd
	h.journalName = name
	h.brokerUID = p.Config.Broker.UID
	h.config = p.Config
	h.proposal = p
	h.mutated = map[string]bool{}
	return nil
}

func (h *SystemHost) verifyBrokerPolicy(ctx context.Context, c Config) error {
	if ctx == nil || ctx.Err() != nil {
		return ErrUnsafe
	}
	p, digest, err := macipc.ReadBrokerPolicy()
	if err != nil || !brokerPolicyMatchesConfig(c, p, digest) {
		return ErrUnsafe
	}
	helper, helperDigest, err := macipc.ReadHelperPolicy()
	if err != nil || !brokerHelperPolicyMatchesConfig(c, p, helper, helperDigest) {
		return ErrUnsafe
	}
	return nil
}

func readNames(fd int) ([]string, error) {
	copyfd, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(copyfd), "transactions")
	defer f.Close()
	names, err := f.Readdirnames(4097)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(names) > 4096 {
		return nil, ErrUnsafe
	}
	return names, nil
}

func (h *SystemHost) Checkpoint(ctx context.Context, s Step) error {
	if ctx == nil || ctx.Err() != nil || h.journal == nil {
		return ErrUnsafe
	}
	if s.Action != "pending" && s.Action != "applied" {
		return ErrUnsafe
	}
	if !h.admitted(h.proposal.Operation, s.Resource) {
		return ErrAuthority
	}
	line, err := json.Marshal(s)
	if err != nil {
		return err
	}
	if _, err = h.journal.Write(append(line, '\n')); err != nil {
		return err
	}
	return h.journal.Sync()
}

func (h *SystemHost) Finish(ctx context.Context) error {
	if h.journal == nil || ctx == nil || ctx.Err() != nil {
		return ErrUnsafe
	}
	if _, err := h.journal.Write([]byte("{\"state\":\"completed\"}\n")); err != nil {
		return err
	}
	if err := h.journal.Sync(); err != nil {
		return err
	}
	if err := h.journal.Close(); err != nil {
		return err
	}
	h.journal = nil
	if err := unix.Renameat(h.journalFD, h.journalName, h.journalFD, "complete-"+strings.TrimPrefix(h.journalName, "intent-")); err != nil {
		return err
	}
	if err := unix.Fsync(h.journalFD); err != nil {
		return err
	}
	unix.Close(h.journalFD)
	h.journalFD = -1
	h.journalName = ""
	h.mu.Unlock()
	return nil
}

func (h *SystemHost) Close() error {
	if h.journal != nil {
		h.journal.Close()
		h.journal = nil
	}
	if h.journalFD >= 0 {
		unix.Close(h.journalFD)
		h.journalFD = -1
		h.mu.Unlock()
	}
	h.proposal = Proposal{}
	h.rollback = false
	h.mutated = nil
	return nil
}

type SystemAuthority struct{ Commands CommandRunner }

func spentReceipt(ctx context.Context, commands CommandRunner, r Receipt) error {
	fd, err := openDir(ctx, commands, approvalDir, true)
	if err != nil {
		return ErrAuthority
	}
	defer unix.Close(fd)
	name := "spent-" + r.Nonce
	data, st, err := readPinned(fd, name, 4096)
	if err != nil || st.Mode&07777 != 0600 ||
		pinnedFileACL(ctx, commands, fd, name, filepath.Join(approvalDir, name), st) != nil {
		return ErrAuthority
	}
	var saved Receipt
	if json.Unmarshal(data, &saved) != nil || saved != r {
		return ErrAuthority
	}
	var pending unix.Stat_t
	if err = unix.Fstatat(fd, "approved-"+r.Nonce, &pending, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.ENOENT) {
		return ErrAuthority
	}
	return nil
}

func (a SystemAuthority) Consume(ctx context.Context, p Proposal, r Receipt) error {
	if !privileged() || !validReceipt(p, r, time.Now()) {
		return ErrAuthority
	}
	commands := a.Commands
	if commands == nil {
		commands = SystemCommands{}
	}
	if !nativeCommands(commands) || verifyController(ctx, commands, p.Config.Controller) != nil ||
		verifyControllerGroupIsolation(ctx, commands, p.Config) != nil {
		return ErrAuthority
	}
	fd, err := openDir(ctx, commands, approvalDir, true)
	if err != nil {
		return ErrAuthority
	}
	defer unix.Close(fd)
	if unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB) != nil {
		return ErrAuthority
	}
	defer unix.Flock(fd, unix.LOCK_UN)
	name := "approved-" + r.Nonce
	data, st, err := readPinned(fd, name, 4096)
	if err != nil || st.Mode&07777 != 0600 ||
		pinnedFileACL(ctx, commands, fd, name, filepath.Join(approvalDir, name), st) != nil {
		return ErrAuthority
	}
	var saved Receipt
	if json.Unmarshal(data, &saved) != nil || saved != r {
		return ErrAuthority
	}
	var exists unix.Stat_t
	if err = unix.Fstatat(fd, "spent-"+r.Nonce, &exists, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.ENOENT) {
		return ErrAuthority
	}
	// Atomic durable rename makes the receipt one-time even across restart.
	if unix.Renameat(fd, name, fd, "spent-"+r.Nonce) != nil || unix.Fsync(fd) != nil {
		return ErrAuthority
	}
	return nil
}
