//go:build linux

package linuxbackend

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
	"path"
	"strings"
	"sync"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

const maxUnitBytes = 64 << 10

const (
	resolveFlags = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV
	markerSuffix = ".codemcp-owner"
)

type Gate interface {
	Authorize(context.Context, osprovision.Operation, *osprovision.Resource) error
}

type ServiceOperation string

const DaemonReload ServiceOperation = "daemon-reload"

type Executor interface {
	Execute(context.Context, ServiceOperation) error
}

type SystemctlExecutor struct{}

func (SystemctlExecutor) Execute(ctx context.Context, operation ServiceOperation) error {
	if operation != DaemonReload {
		return osprovision.ErrUnsupported
	}
	return exec.CommandContext(ctx, "/usr/bin/systemctl", "daemon-reload").Run()
}

func (SystemctlExecutor) ExecuteService(ctx context.Context, action osprovision.ServiceAction, name string) error {
	if name != "codemcp-credential-broker.service" && name != "codemcp-worker-helper.service" {
		return osprovision.ErrUnsafe
	}
	switch action {
	case osprovision.EnableService, osprovision.StartService, osprovision.StopService, osprovision.DisableService:
		output, err := boundedPrincipalCommand(ctx, "/usr/bin/systemctl", "--system", "--no-pager", "show", name,
			"--property=Id", "--property=LoadState", "--property=FragmentPath",
			"--property=DropInPaths", "--property=Transient", "--property=NeedDaemonReload")
		if err != nil || !verifiedLoadedUnit(output, name) {
			return osprovision.ErrUnsafe
		}
		return exec.CommandContext(ctx, "/usr/bin/systemctl", "--system", string(action), name).Run()
	default:
		return osprovision.ErrUnsupported
	}
}

func (SystemctlExecutor) InspectService(ctx context.Context, name string) (osprovision.ServiceState, error) {
	if name != "codemcp-credential-broker.service" && name != "codemcp-worker-helper.service" {
		return osprovision.ServiceState{}, osprovision.ErrUnsafe
	}
	output, err := boundedPrincipalCommand(ctx, "/usr/bin/systemctl", "--system", "--no-pager", "show", name,
		"--property=Id", "--property=LoadState", "--property=FragmentPath", "--property=DropInPaths",
		"--property=Transient", "--property=NeedDaemonReload", "--property=UnitFileState", "--property=ActiveState")
	if err != nil {
		return osprovision.ServiceState{}, osprovision.ErrUnsafe
	}
	return parseLoadedServiceState(output, name)
}

func parseLoadedServiceState(output, name string) (osprovision.ServiceState, error) {
	var state osprovision.ServiceState
	if !strings.HasSuffix(output, "\n") || len(output) > 8192 {
		return state, osprovision.ErrUnsafe
	}
	fields := map[string]string{}
	for _, line := range strings.Split(strings.TrimSuffix(output, "\n"), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok || key == "" || strings.ContainsAny(key+value, "\r\n") {
			return state, osprovision.ErrUnsafe
		}
		if _, exists := fields[key]; exists {
			return state, osprovision.ErrUnsafe
		}
		fields[key] = value
	}
	if len(fields) != 8 {
		return state, osprovision.ErrUnsafe
	}
	baseline := ""
	for _, key := range []string{"Id", "LoadState", "FragmentPath", "DropInPaths", "Transient", "NeedDaemonReload"} {
		baseline += key + "=" + fields[key] + "\n"
	}
	if !verifiedLoadedUnit(baseline, name) {
		return state, osprovision.ErrUnsafe
	}
	switch fields["UnitFileState"] {
	case "enabled":
		state.Enabled = true
	case "disabled":
	default:
		return state, osprovision.ErrUnsafe
	}
	switch fields["ActiveState"] {
	case "active":
		state.Active = true
	case "inactive":
	default:
		return state, osprovision.ErrUnsafe
	}
	return state, nil
}

func verifiedLoadedUnit(output, name string) bool {
	if !strings.HasSuffix(output, "\n") || len(output) > 8192 {
		return false
	}
	fields := map[string]string{}
	for _, line := range strings.Split(strings.TrimSuffix(output, "\n"), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok || key == "" || strings.ContainsAny(key, "\r\n") {
			return false
		}
		if _, duplicate := fields[key]; duplicate {
			return false
		}
		fields[key] = value
	}
	return len(fields) == 6 && fields["Id"] == name && fields["LoadState"] == "loaded" &&
		fields["FragmentPath"] == "/etc/systemd/system/"+name && fields["DropInPaths"] == "" &&
		fields["Transient"] == "no" && fields["NeedDaemonReload"] == "no"
}

type ServiceExecutor interface {
	ExecuteService(context.Context, osprovision.ServiceAction, string) error
}
type ServiceInspector interface {
	InspectService(context.Context, string) (osprovision.ServiceState, error)
}

type Config struct {
	Operation  osprovision.Operation
	Gate       Gate
	Executor   Executor
	Units      map[string][]byte
	Principals PrincipalManager
}

type Backend struct {
	root               int
	rootUID            int
	rootGID            int
	uid                func() int
	config             Config
	mu                 sync.Mutex
	requireInitialRoot bool
}

var _ osprovision.Backend = (*Backend)(nil)

func New(config Config) (*Backend, error) {
	if !validOperation(config.Operation) || config.Gate == nil || !initialNamespaceRoot() {
		return nil, osprovision.ErrAuthority
	}
	gate, ok := config.Gate.(*ApprovalAuthority)
	if !ok || !gate.ready() {
		return nil, osprovision.ErrAuthority
	}
	if config.Principals == nil {
		config.Principals = SystemPrincipals{}
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	b, err := newWithRoot(fd, 0, 0, os.Geteuid, config)
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	b.requireInitialRoot = true
	return b, nil
}

func newWithRoot(fd, uid, gid int, effectiveUID func() int, config Config) (*Backend, error) {
	if !validOperation(config.Operation) || config.Gate == nil || effectiveUID == nil {
		return nil, osprovision.ErrAuthority
	}
	for name, contents := range config.Units {
		if !allowed(osprovision.Resource{Kind: osprovision.Unit, Name: name, Digest: strings.Repeat("0", 64)}) || len(contents) == 0 || len(contents) > maxUnitBytes {
			return nil, fmt.Errorf("unit bytes or path invalid: %w", osprovision.ErrUnsafe)
		}
	}
	copied := make(map[string][]byte, len(config.Units))
	for name, contents := range config.Units {
		copied[name] = append([]byte(nil), contents...)
	}
	config.Units = copied
	var rootStat unix.Stat_t
	if err := unix.Fstat(fd, &rootStat); err != nil || rootStat.Mode&unix.S_IFMT != unix.S_IFDIR || int(rootStat.Uid) != uid || int(rootStat.Gid) != gid || rootStat.Mode&0022 != 0 {
		return nil, fmt.Errorf("root descriptor verification failed (stat=%v mode=%#o owner=%d:%d expected=%d:%d): %w", err, rootStat.Mode, rootStat.Uid, rootStat.Gid, uid, gid, osprovision.ErrUnsafe)
	}
	return &Backend{root: fd, rootUID: uid, rootGID: gid, uid: effectiveUID, config: config}, nil
}

func (b *Backend) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.root < 0 {
		return nil
	}
	err := unix.Close(b.root)
	b.root = -1
	return err
}

func validOperation(op osprovision.Operation) bool {
	return op == osprovision.Install || op == osprovision.Repair || op == osprovision.Uninstall
}

func allowed(r osprovision.Resource) bool {
	switch r.Kind {
	case osprovision.Principal:
		return (r.Name == "cm_broker" || r.Name == "cm_worker") && r.UID > 0 && r.GID > 0
	case osprovision.Directory:
		switch r.Name {
		case "/run/codemcp/broker", "/run/codemcp/worker", "/var/lib/codemcp/broker", "/var/lib/codemcp/worker":
			return r.UID > 0 && r.GID > 0 && (r.Mode == 0700 || r.Mode == 02710) && r.Digest == ""
		}
	case osprovision.Unit:
		if r.Name != "/etc/systemd/system/codemcp-credential-broker.service" && r.Name != "/etc/systemd/system/codemcp-worker-helper.service" {
			return false
		}
		if r.UID != 0 || r.GID != 0 || r.Mode != 0 || len(r.Digest) != 64 {
			return false
		}
		for _, c := range r.Digest {
			if !strings.ContainsRune("0123456789abcdef", c) {
				return false
			}
		}
		return true
	}
	return false
}

func (b *Backend) authorize(ctx context.Context, r *osprovision.Resource, operation osprovision.Operation) error {
	if b.root < 0 || b.uid() != b.rootUID || b.config.Gate == nil || b.config.Operation != operation || (b.requireInitialRoot && !initialNamespaceRoot()) {
		return osprovision.ErrAuthority
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := b.config.Gate.Authorize(ctx, operation, r); err != nil {
		return fmt.Errorf("%w: %v", osprovision.ErrAuthority, err)
	}
	return nil
}

func (b *Backend) check(ctx context.Context, r osprovision.Resource, operation osprovision.Operation) error {
	if !allowed(r) {
		return osprovision.ErrUnsafe
	}
	if r.Kind == osprovision.Principal && b.config.Principals == nil {
		return osprovision.ErrUnsupported
	}
	if err := b.authorize(ctx, &r, operation); err != nil {
		return err
	}
	return nil
}

func (b *Backend) Inspect(ctx context.Context, r osprovision.Resource) (osprovision.Observation, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.check(ctx, r, b.config.Operation); err != nil {
		return osprovision.Observation{}, err
	}
	return b.inspect(r)
}

func (b *Backend) inspect(r osprovision.Resource) (osprovision.Observation, error) {
	if r.Kind == osprovision.Principal {
		return b.inspectPrincipal(r)
	}
	o := osprovision.Observation{SafeChain: true, NoFollow: true}
	parent, name, missing, err := b.parent(r.Name, false)
	if err != nil {
		return osprovision.Observation{}, err
	}
	if missing {
		return o, nil
	}
	defer unix.Close(parent)
	fd, err := child(parent, name, unix.O_RDONLY)
	if errors.Is(err, unix.ENOENT) {
		return o, nil
	}
	if err != nil {
		return osprovision.Observation{}, err
	}
	defer unix.Close(fd)
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil {
		return osprovision.Observation{}, err
	}
	o.Exists = true
	o.UID, o.GID, o.Mode = int(s.Uid), int(s.Gid), uint32(s.Mode&07777)
	var digest string
	switch r.Kind {
	case osprovision.Directory:
		if s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Nlink < 2 {
			return osprovision.Observation{}, osprovision.ErrUnsafe
		}
	case osprovision.Unit:
		if s.Mode&unix.S_IFMT != unix.S_IFREG || s.Nlink != 1 {
			return osprovision.Observation{}, osprovision.ErrUnsafe
		}
		digest, err = hashFD(fd)
		if err != nil {
			return osprovision.Observation{}, err
		}
		o.Digest = digest
	default:
		return osprovision.Observation{}, osprovision.ErrUnsupported
	}
	stamp, ok, err := b.readStamp(parent, name)
	if err != nil {
		return osprovision.Observation{}, err
	}
	if ok && stamp.Kind == r.Kind && stamp.Name == r.Name && stamp.Dev == uint64(s.Dev) && stamp.Ino == s.Ino &&
		stamp.CTimeSec == s.Ctim.Sec && stamp.CTimeNSec == s.Ctim.Nsec &&
		stamp.UID == o.UID && stamp.GID == o.GID && stamp.Mode == o.Mode && stamp.Digest == digest {
		o.OperatorOwned = true
	}
	if r.Kind == osprovision.Unit && (o.UID != b.rootUID || o.GID != b.rootGID || o.Mode != 0644) {
		o.OperatorOwned = false
	}
	return o, nil
}

type ownership struct {
	Kind      osprovision.Kind `json:"kind"`
	Name      string           `json:"name"`
	Dev       uint64           `json:"dev"`
	Ino       uint64           `json:"ino"`
	CTimeSec  int64            `json:"ctime_sec"`
	CTimeNSec int64            `json:"ctime_nsec"`
	UID       int              `json:"uid"`
	GID       int              `json:"gid"`
	Mode      uint32           `json:"mode"`
	Digest    string           `json:"digest,omitempty"`
}

func (b *Backend) readStamp(parent int, name string) (ownership, bool, error) {
	fd, err := child(parent, "."+name+markerSuffix, unix.O_RDONLY)
	if errors.Is(err, unix.ENOENT) {
		return ownership{}, false, nil
	}
	if err != nil {
		return ownership{}, false, err
	}
	file := os.NewFile(uintptr(fd), "owner-stamp")
	defer file.Close()
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil {
		return ownership{}, false, err
	}
	if s.Mode&unix.S_IFMT != unix.S_IFREG || s.Nlink != 1 || s.Uid != uint32(b.rootUID) || s.Gid != uint32(b.rootGID) || s.Mode&07777 != 0600 || s.Size > 1024 {
		return ownership{}, false, osprovision.ErrUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(file, 1025))
	if err != nil || len(data) > 1024 {
		return ownership{}, false, osprovision.ErrUnsafe
	}
	var stamp ownership
	if json.Unmarshal(data, &stamp) != nil {
		return ownership{}, false, osprovision.ErrUnsafe
	}
	return stamp, true, nil
}

func hashFD(fd int) (string, error) {
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil || s.Size > maxUnitBytes || s.Size < 0 {
		return "", osprovision.ErrUnsafe
	}
	dup, err := unix.Dup(fd)
	if err != nil {
		return "", err
	}
	file := os.NewFile(uintptr(dup), "unit")
	defer file.Close()
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, maxUnitBytes+1))
	if err != nil || n != s.Size {
		return "", osprovision.ErrUnsafe
	}
	var after unix.Stat_t
	if err := unix.Fstat(fd, &after); err != nil || after.Ino != s.Ino || after.Dev != s.Dev || after.Size != s.Size || after.Mtim != s.Mtim || after.Ctim != s.Ctim {
		return "", osprovision.ErrUnsafe
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func child(parent int, name string, flags int) (int, error) {
	return unix.Openat2(parent, name, &unix.OpenHow{
		Flags:   uint64(flags | unix.O_CLOEXEC | unix.O_NOFOLLOW),
		Resolve: resolveFlags,
	})
}

func (b *Backend) parent(target string, create bool) (int, string, bool, error) {
	if !path.IsAbs(target) || path.Clean(target) != target {
		return -1, "", false, osprovision.ErrUnsafe
	}
	parts := strings.Split(strings.TrimPrefix(target, "/"), "/")
	fd, err := unix.Dup(b.root)
	if err != nil {
		return -1, "", false, err
	}
	for i, part := range parts[:len(parts)-1] {
		if err := b.checkParent(fd); err != nil {
			unix.Close(fd)
			return -1, "", false, err
		}
		next, err := child(fd, part, unix.O_RDONLY|unix.O_DIRECTORY)
		if errors.Is(err, unix.ENOENT) && i == len(parts)-2 && part == "codemcp" && (strings.HasPrefix(target, "/run/codemcp/") || strings.HasPrefix(target, "/var/lib/codemcp/")) {
			if !create {
				unix.Close(fd)
				return -1, "", true, nil
			}
			if err = unix.Mkdirat(fd, part, 0755); err != nil && !errors.Is(err, unix.EEXIST) {
				unix.Close(fd)
				return -1, "", false, err
			}
			next, err = child(fd, part, unix.O_RDONLY|unix.O_DIRECTORY)
		}
		unix.Close(fd)
		if err != nil {
			return -1, "", false, err
		}
		fd = next
	}
	if err := b.checkParent(fd); err != nil {
		unix.Close(fd)
		return -1, "", false, err
	}
	return fd, parts[len(parts)-1], false, nil
}

func (b *Backend) checkParent(fd int) error {
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil {
		return err
	}
	if s.Mode&unix.S_IFMT != unix.S_IFDIR || int(s.Uid) != b.rootUID || int(s.Gid) != b.rootGID || s.Mode&0022 != 0 {
		return osprovision.ErrUnsafe
	}
	return nil
}

func (b *Backend) createStamp(parent int, name string, stamp ownership) error {
	data, err := json.Marshal(stamp)
	if err != nil {
		return err
	}
	stage, err := b.stageMarker(parent, data)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(parent, stage, 0)
	if err := unix.Renameat2(parent, stage, parent, "."+name+markerSuffix, unix.RENAME_NOREPLACE); err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) stampFor(r osprovision.Resource, fd int) (ownership, error) {
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil {
		return ownership{}, err
	}
	stamp := ownership{Kind: r.Kind, Name: r.Name, Dev: uint64(s.Dev), Ino: s.Ino,
		CTimeSec: s.Ctim.Sec, CTimeNSec: s.Ctim.Nsec,
		UID: int(s.Uid), GID: int(s.Gid), Mode: uint32(s.Mode & 07777)}
	if r.Kind == osprovision.Unit {
		digest, err := hashFD(fd)
		if err != nil {
			return ownership{}, err
		}
		stamp.Digest = digest
	}
	return stamp, nil
}

func (b *Backend) Create(ctx context.Context, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.config.Operation != osprovision.Install && b.config.Operation != osprovision.Repair {
		return osprovision.ErrAuthority
	}
	if err := b.check(ctx, r, b.config.Operation); err != nil {
		return err
	}
	before, err := b.inspect(r)
	if err != nil {
		return err
	}
	if before.Exists {
		return osprovision.ErrUnsafe
	}
	parent, name, missing, err := b.intentParent(r, true)
	if err != nil {
		return err
	}
	if missing {
		return osprovision.ErrUnsafe
	}
	defer unix.Close(parent)
	if err := b.beginIntent(parent, name, b.config.Operation, r); err != nil {
		return err
	}
	if err := b.createResource(ctx, r); err != nil {
		if cleanup := b.replayIntent(ctx, parent, name, r); cleanup != nil {
			return errors.Join(err, fmt.Errorf("provisioning recovery required: %w", cleanup))
		}
		return err
	}
	after, err := b.inspect(r)
	if err != nil || !after.OperatorOwned || !matchesIntent(r, after, b.rootUID, b.rootGID) {
		return osprovision.ErrUnsafe
	}
	return b.clearIntent(parent, name)
}

func (b *Backend) createResource(ctx context.Context, r osprovision.Resource) error {
	if r.Kind == osprovision.Principal {
		return b.createPrincipal(ctx, r)
	}
	if r.Kind == osprovision.Unit {
		return b.createUnit(r)
	}
	parent, name, _, err := b.parent(r.Name, true)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	if _, ok, err := b.readStamp(parent, name); err != nil || ok {
		if err != nil {
			return err
		}
		return osprovision.ErrUnsafe
	}
	if err := unix.Mkdirat(parent, name, r.Mode); err != nil {
		return err
	}
	fd, err := child(parent, name, unix.O_RDONLY|unix.O_DIRECTORY)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	if err = unix.Fchown(fd, r.UID, r.GID); err == nil {
		err = unix.Fchmod(fd, r.Mode)
	}
	if err != nil {
		return err
	}
	stamp, err := b.stampFor(r, fd)
	if err != nil {
		return err
	}
	if stamp.UID != r.UID || stamp.GID != r.GID || stamp.Mode != r.Mode {
		return osprovision.ErrUnsafe
	}
	if err := b.createStamp(parent, name, stamp); err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) unitBytes(r osprovision.Resource) ([]byte, error) {
	data, ok := b.config.Units[r.Name]
	if !ok || len(data) == 0 || len(data) > maxUnitBytes {
		return nil, osprovision.ErrUnsupported
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != r.Digest {
		return nil, osprovision.ErrUnsafe
	}
	return data, nil
}

func (b *Backend) stageUnit(parent int, data []byte) (string, error) {
	for i := 0; i < 8; i++ {
		var nonce [16]byte
		if _, err := unix.Getrandom(nonce[:], 0); err != nil {
			return "", err
		}
		name := ".codemcp-staged-" + hex.EncodeToString(nonce[:])
		fd, err := unix.Openat(parent, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0600)
		if errors.Is(err, unix.EEXIST) {
			continue
		}
		if err != nil {
			return "", err
		}
		file := os.NewFile(uintptr(fd), name)
		_, err = file.Write(data)
		if err == nil {
			err = file.Chown(b.rootUID, b.rootGID)
		}
		if err == nil {
			err = file.Chmod(0644)
		}
		if err == nil {
			err = file.Sync()
		}
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			unix.Unlinkat(parent, name, 0)
			return "", err
		}
		return name, nil
	}
	return "", osprovision.ErrUnsafe
}

func (b *Backend) createUnit(r osprovision.Resource) error {
	data, err := b.unitBytes(r)
	if err != nil {
		return err
	}
	parent, name, _, err := b.parent(r.Name, false)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	if _, ok, err := b.readStamp(parent, name); err != nil || ok {
		if err != nil {
			return err
		}
		return osprovision.ErrUnsafe
	}
	stage, err := b.stageUnit(parent, data)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(parent, stage, 0)
	if err := unix.Renameat2(parent, stage, parent, name, unix.RENAME_NOREPLACE); err != nil {
		return err
	}
	fd, err := child(parent, name, unix.O_RDONLY)
	if err != nil {
		return err
	}
	stamp, err := b.stampFor(r, fd)
	unix.Close(fd)
	if err != nil {
		return err
	}
	if stamp.Digest != r.Digest || stamp.UID != b.rootUID || stamp.GID != b.rootGID || stamp.Mode != 0644 {
		return osprovision.ErrUnsafe
	}
	if err := b.createStamp(parent, name, stamp); err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) Repair(ctx context.Context, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.check(ctx, r, osprovision.Repair); err != nil {
		return err
	}
	if r.Kind != osprovision.Unit {
		return osprovision.ErrUnsupported
	}
	data, err := b.unitBytes(r)
	if err != nil {
		return err
	}
	return b.repairUnit(ctx, r, data)
}

func (b *Backend) replaceStamp(parent int, name string, stamp ownership) error {
	data, err := json.Marshal(stamp)
	if err != nil {
		return err
	}
	stage, err := b.stageMarker(parent, data)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(parent, stage, 0)
	return unix.Renameat(parent, stage, parent, "."+name+markerSuffix)
}

func (b *Backend) stageMarker(parent int, data []byte) (string, error) {
	for i := 0; i < 8; i++ {
		var nonce [16]byte
		if _, err := unix.Getrandom(nonce[:], 0); err != nil {
			return "", err
		}
		name := ".codemcp-owner-staged-" + hex.EncodeToString(nonce[:])
		fd, err := unix.Openat(parent, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0600)
		if errors.Is(err, unix.EEXIST) {
			continue
		}
		if err != nil {
			return "", err
		}
		file := os.NewFile(uintptr(fd), name)
		_, err = file.Write(data)
		if err == nil {
			err = file.Chown(b.rootUID, b.rootGID)
		}
		if err == nil {
			err = file.Chmod(0600)
		}
		if err == nil {
			err = file.Sync()
		}
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			unix.Unlinkat(parent, name, 0)
			return "", err
		}
		return name, nil
	}
	return "", osprovision.ErrUnsafe
}

func (b *Backend) verifyInode(parent int, name string, before unix.Stat_t) error {
	fd, err := child(parent, name, unix.O_RDONLY)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var current unix.Stat_t
	if err := unix.Fstat(fd, &current); err != nil {
		return err
	}
	if current.Dev != before.Dev || current.Ino != before.Ino || current.Ctim != before.Ctim || current.Mtim != before.Mtim || current.Mode != before.Mode || current.Uid != before.Uid || current.Gid != before.Gid {
		return osprovision.ErrUnsafe
	}
	return nil
}

func (b *Backend) ownedCurrent(parent int, name string, r osprovision.Resource, fd int) (unix.Stat_t, error) {
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil {
		return s, err
	}
	if r.Kind == osprovision.Unit {
		if s.Mode&unix.S_IFMT != unix.S_IFREG || s.Nlink != 1 || int(s.Uid) != b.rootUID || int(s.Gid) != b.rootGID || s.Mode&07777 != 0644 {
			return s, osprovision.ErrUnsafe
		}
	} else if r.Kind == osprovision.Directory {
		if s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Nlink < 2 {
			return s, osprovision.ErrUnsafe
		}
	} else {
		return s, osprovision.ErrUnsupported
	}
	observed, err := b.stampFor(r, fd)
	if err != nil {
		return s, err
	}
	saved, exists, err := b.readStamp(parent, name)
	if err != nil {
		return s, err
	}
	if !exists || observed != saved {
		return s, osprovision.ErrUnsafe
	}
	return s, nil
}

func (b *Backend) Remove(ctx context.Context, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.check(ctx, r, osprovision.Uninstall); err != nil {
		return err
	}
	before, err := b.inspect(r)
	if err != nil {
		return err
	}
	if !before.OperatorOwned || !matchesIntent(r, before, b.rootUID, b.rootGID) {
		return osprovision.ErrUnsafe
	}
	if r.Kind == osprovision.Unit {
		if err := b.unitInactive(ctx, r); err != nil {
			return err
		}
	}
	parent, name, missing, err := b.intentParent(r, false)
	if err != nil {
		return err
	}
	if missing {
		return osprovision.ErrUnsafe
	}
	defer unix.Close(parent)
	if err := b.beginIntent(parent, name, osprovision.Uninstall, r); err != nil {
		return err
	}
	if err := b.removeOwned(ctx, r); err != nil {
		return fmt.Errorf("uninstall replay required: %w", err)
	}
	return b.clearIntent(parent, name)
}

func (b *Backend) UndoCreated(ctx context.Context, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.config.Operation != osprovision.Install && b.config.Operation != osprovision.Repair {
		return osprovision.ErrAuthority
	}
	if err := b.check(ctx, r, b.config.Operation); err != nil {
		return err
	}
	return b.removeOwned(ctx, r)
}

func (b *Backend) removeOwned(ctx context.Context, r osprovision.Resource) error {
	if r.Kind == osprovision.Principal {
		return b.removePrincipal(ctx, r)
	}
	before, err := b.inspect(r)
	if err != nil {
		return err
	}
	if !before.Exists || !before.OperatorOwned || (r.Kind == osprovision.Directory && (before.UID != r.UID || before.GID != r.GID || before.Mode != r.Mode)) || (r.Kind == osprovision.Unit && before.Digest != r.Digest) {
		return osprovision.ErrUnsafe
	}
	parent, name, _, err := b.parent(r.Name, false)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	fd, err := child(parent, name, unix.O_RDONLY)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	original, err := b.ownedCurrent(parent, name, r, fd)
	if err != nil {
		return err
	}
	if err := b.verifyInode(parent, name, original); err != nil {
		return err
	}
	if r.Kind == osprovision.Directory {
		err = unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
	} else {
		err = unix.Unlinkat(parent, name, 0)
	}
	if err != nil {
		return err
	}
	if err := unix.Unlinkat(parent, "."+name+markerSuffix, 0); err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) ReloadUnits(ctx context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.authorize(ctx, nil, b.config.Operation); err != nil {
		return err
	}
	if b.config.Executor == nil {
		return osprovision.ErrUnsupported
	}
	return b.config.Executor.Execute(ctx, DaemonReload)
}

func (b *Backend) Service(ctx context.Context, action osprovision.ServiceAction, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.service(ctx, action, r, false)
}

func (b *Backend) UndoService(ctx context.Context, action osprovision.ServiceAction, r osprovision.Resource) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !validOperation(b.config.Operation) {
		return osprovision.ErrAuthority
	}
	if b.config.Operation == osprovision.Uninstall && action != osprovision.StartService && action != osprovision.EnableService {
		return osprovision.ErrAuthority
	}
	if b.config.Operation != osprovision.Uninstall && action != osprovision.StopService && action != osprovision.DisableService {
		return osprovision.ErrAuthority
	}
	return b.service(ctx, action, r, true)
}

func (b *Backend) service(ctx context.Context, action osprovision.ServiceAction, r osprovision.Resource, rollback bool) error {
	if r.Kind != osprovision.Unit || !allowed(r) {
		return osprovision.ErrUnsafe
	}
	if err := b.authorize(ctx, &r, b.config.Operation); err != nil {
		return err
	}
	service, ok := b.config.Executor.(ServiceExecutor)
	if !ok {
		return osprovision.ErrUnsupported
	}
	seen, err := b.inspect(r)
	if err != nil {
		return err
	}
	if !seen.Exists || !seen.OperatorOwned || seen.Digest != r.Digest {
		return osprovision.ErrUnsafe
	}
	if rollback {
		if b.config.Operation == osprovision.Uninstall && action != osprovision.StartService && action != osprovision.EnableService {
			return osprovision.ErrAuthority
		}
	} else if b.config.Operation == osprovision.Uninstall {
		if action != osprovision.StopService && action != osprovision.DisableService {
			return osprovision.ErrAuthority
		}
	} else if !rollback && action != osprovision.EnableService && action != osprovision.StartService {
		return osprovision.ErrAuthority
	}
	return service.ExecuteService(ctx, action, path.Base(r.Name))
}

func (b *Backend) InspectService(ctx context.Context, r osprovision.Resource) (osprovision.ServiceState, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if r.Kind != osprovision.Unit || !allowed(r) {
		return osprovision.ServiceState{}, osprovision.ErrUnsafe
	}
	if err := b.authorize(ctx, &r, b.config.Operation); err != nil {
		return osprovision.ServiceState{}, err
	}
	inspector, ok := b.config.Executor.(ServiceInspector)
	if !ok {
		return osprovision.ServiceState{}, osprovision.ErrUnsupported
	}
	seen, err := b.inspect(r)
	if err != nil || !seen.Exists || !seen.OperatorOwned || seen.Digest != r.Digest {
		return osprovision.ServiceState{}, osprovision.ErrUnsafe
	}
	return inspector.InspectService(ctx, path.Base(r.Name))
}
