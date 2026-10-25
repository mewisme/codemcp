//go:build linux

package linuxbackend

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

const maxReceiptEntries = 4096

type approvalScopeKey struct{}
type approvalScope struct {
	authority *ApprovalAuthority
	proposal  osprovision.Proposal
	active    atomic.Bool
}

type storedApproval struct {
	Receipt   osprovision.Receipt `json:"receipt"`
	ExpiresAt int64               `json:"expires_at"`
}

type ApprovalAuthority struct {
	fd       int
	ownerUID int
	ownerGID int
	uid      func() int
	attest   func() bool
	mu       sync.Mutex
}

var _ osprovision.Authority = (*ApprovalAuthority)(nil)
var _ osprovision.ScopedAuthority = (*ApprovalAuthority)(nil)
var _ osprovision.ApprovalFinalizer = (*ApprovalAuthority)(nil)
var _ Gate = (*ApprovalAuthority)(nil)

func OpenApprovalAuthority() (*ApprovalAuthority, error) {
	if !initialNamespaceRoot() {
		return nil, osprovision.ErrAuthority
	}
	root, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(root)
	fd, err := approvalDirectory(root, false)
	if err != nil {
		return nil, err
	}
	a, err := newApprovalAuthority(fd, 0, 0, os.Geteuid, initialNamespaceRoot)
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	return a, nil
}

func InitializeApprovalDirectory() error {
	if !initialNamespaceRoot() {
		return osprovision.ErrAuthority
	}
	root, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer unix.Close(root)
	fd, err := approvalDirectory(root, true)
	if err != nil {
		return err
	}
	return unix.Close(fd)
}

func approvalDirectory(root int, create bool) (int, error) {
	fd, err := unix.Dup(root)
	if err != nil {
		return -1, err
	}
	for i, part := range []string{"var", "lib", "codemcp", "approvals"} {
		var s unix.Stat_t
		if err := unix.Fstat(fd, &s); err != nil || s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Uid != 0 || s.Gid != 0 || s.Mode&0022 != 0 {
			unix.Close(fd)
			return -1, osprovision.ErrUnsafe
		}
		next, err := child(fd, part, unix.O_RDONLY|unix.O_DIRECTORY)
		if errors.Is(err, unix.ENOENT) && create && i >= 2 {
			mode := uint32(0755)
			if i == 3 {
				mode = 0700
			}
			if err = unix.Mkdirat(fd, part, mode); err != nil && !errors.Is(err, unix.EEXIST) {
				unix.Close(fd)
				return -1, err
			}
			next, err = child(fd, part, unix.O_RDONLY|unix.O_DIRECTORY)
			if err == nil {
				err = unix.Fsync(fd)
			}
		}
		unix.Close(fd)
		if err != nil {
			if next >= 0 {
				unix.Close(next)
			}
			return -1, err
		}
		fd = next
	}
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil || s.Mode&unix.S_IFMT != unix.S_IFDIR || s.Uid != 0 || s.Gid != 0 || s.Mode&07777 != 0700 {
		unix.Close(fd)
		return -1, osprovision.ErrUnsafe
	}
	return fd, nil
}

func newApprovalAuthority(fd, uid, gid int, euid func() int, attest func() bool) (*ApprovalAuthority, error) {
	var s unix.Stat_t
	if euid == nil || attest == nil {
		return nil, osprovision.ErrAuthority
	}
	if err := unix.Fstat(fd, &s); err != nil || s.Mode&unix.S_IFMT != unix.S_IFDIR || int(s.Uid) != uid || int(s.Gid) != gid || s.Mode&07777 != 0700 {
		return nil, osprovision.ErrUnsafe
	}
	return &ApprovalAuthority{fd: fd, ownerUID: uid, ownerGID: gid, uid: euid, attest: attest}, nil
}

func (a *ApprovalAuthority) Close() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.fd < 0 {
		return nil
	}
	err := unix.Close(a.fd)
	a.fd = -1
	return err
}

func (a *ApprovalAuthority) ready() bool {
	return a != nil && a.fd >= 0 && a.uid() == 0 && a.attest()
}

func (a *ApprovalAuthority) EffectiveUID(context.Context) (int, error) {
	if a == nil {
		return -1, osprovision.ErrAuthority
	}
	return a.uid(), nil
}

func (a *ApprovalAuthority) AuthenticatedRoot(context.Context) (bool, error) {
	return a.ready(), nil
}

func (a *ApprovalAuthority) ConsumeApproval(context.Context, osprovision.Receipt) error {
	return osprovision.ErrAuthority
}

func (a *ApprovalAuthority) Authorize(ctx context.Context, op osprovision.Operation, r *osprovision.Resource) error {
	if !a.ready() {
		return osprovision.ErrAuthority
	}
	scope, ok := ctx.Value(approvalScopeKey{}).(*approvalScope)
	if !ok || scope.authority != a || !scope.active.Load() || scope.proposal.Operation != op {
		return osprovision.ErrAuthority
	}
	if r == nil {
		for _, resource := range scope.proposal.Resources {
			if resource.Kind == osprovision.Unit {
				return nil
			}
		}
		return osprovision.ErrAuthority
	}
	for _, resource := range scope.proposal.Resources {
		if reflect.DeepEqual(resource, *r) {
			return nil
		}
	}
	return osprovision.ErrAuthority
}

func (a *ApprovalAuthority) Approve(ctx context.Context, p osprovision.Proposal, receipt osprovision.Receipt) (context.Context, error) {
	digest, err := osprovision.Digest(p)
	if err != nil || receipt.ProposalDigest != digest || receipt.Operation != p.Operation {
		return nil, osprovision.ErrAuthority
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.ready() || ctx.Err() != nil {
		return nil, osprovision.ErrAuthority
	}
	if err := unix.Flock(a.fd, unix.LOCK_EX); err != nil {
		return nil, err
	}
	defer unix.Flock(a.fd, unix.LOCK_UN)
	if err := a.consume(receipt); err != nil {
		return nil, err
	}
	scope := &approvalScope{authority: a, proposal: p}
	scope.active.Store(true)
	return context.WithValue(ctx, approvalScopeKey{}, scope), nil
}

func (a *ApprovalAuthority) FinishApproval(ctx context.Context) {
	scope, ok := ctx.Value(approvalScopeKey{}).(*approvalScope)
	if ok && scope.authority == a {
		scope.active.Store(false)
	}
}

func (a *ApprovalAuthority) Issue(ctx context.Context, p osprovision.Proposal, conn *net.UnixConn) (osprovision.Receipt, error) {
	if conn == nil || !a.ready() {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	var peer *unix.Ucred
	if err := raw.Control(func(fd uintptr) {
		peer, err = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil || peer == nil || peer.Uid != 0 || peer.Pid <= 0 || int(peer.Pid) == os.Getpid() {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	ns, err := os.Readlink("/proc/" + strconv.Itoa(int(peer.Pid)) + "/ns/user")
	if err != nil || ns != "user:[4026531837]" {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	for _, name := range []string{"uid_map", "gid_map"} {
		data, err := os.ReadFile("/proc/" + strconv.Itoa(int(peer.Pid)) + "/" + name)
		if err != nil || !initialIDMap(string(data)) {
			return osprovision.Receipt{}, osprovision.ErrAuthority
		}
	}
	operator, err := verifiedLoginUID(int(peer.Pid))
	if err != nil {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	return a.issueForOperator(ctx, p, operator)
}

func verifiedLoginUID(pid int) (string, error) {
	if pid <= 0 {
		return "", osprovision.ErrAuthority
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/loginuid")
	if err != nil || len(data) > 32 {
		return "", osprovision.ErrAuthority
	}
	uid, err := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 32)
	if err != nil || uid == 0 || uid == 4294967295 {
		return "", osprovision.ErrAuthority
	}
	return "loginuid:" + strconv.FormatUint(uid, 10), nil
}

func validOperator(operator string) bool {
	id, ok := strings.CutPrefix(operator, "loginuid:")
	if !ok || id == "" || strings.TrimLeft(id, "0123456789") != "" {
		return false
	}
	uid, err := strconv.ParseUint(id, 10, 32)
	return err == nil && uid != 0 && uid != 4294967295 && strconv.FormatUint(uid, 10) == id
}

func (a *ApprovalAuthority) issueForOperator(ctx context.Context, p osprovision.Proposal, operator string) (osprovision.Receipt, error) {
	digest, err := osprovision.Digest(p)
	if err != nil || !validOperator(operator) {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.ready() || ctx.Err() != nil {
		return osprovision.Receipt{}, osprovision.ErrAuthority
	}
	if err := unix.Flock(a.fd, unix.LOCK_EX); err != nil {
		return osprovision.Receipt{}, err
	}
	defer unix.Flock(a.fd, unix.LOCK_UN)
	if err := a.checkQuota(); err != nil {
		return osprovision.Receipt{}, err
	}
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return osprovision.Receipt{}, err
	}
	receipt := osprovision.Receipt{ProposalDigest: digest, Operation: p.Operation, Operator: operator, Nonce: hex.EncodeToString(random[:])}
	data, err := json.Marshal(storedApproval{Receipt: receipt, ExpiresAt: time.Now().Add(5 * time.Minute).Unix()})
	if err != nil {
		return osprovision.Receipt{}, err
	}
	name := receiptName(receipt)
	fd, err := unix.Openat(a.fd, ".approved-"+name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return osprovision.Receipt{}, err
	}
	f := os.NewFile(uintptr(fd), "approval")
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return osprovision.Receipt{}, err
	}
	if err := unix.Fsync(a.fd); err != nil {
		return osprovision.Receipt{}, err
	}
	return receipt, nil
}

func receiptName(receipt osprovision.Receipt) string {
	encoded, _ := json.Marshal(receipt)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func (a *ApprovalAuthority) checkQuota() error {
	copyFD, err := unix.Openat(a.fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(copyFD), "approvals-directory")
	defer f.Close()
	entries, err := f.ReadDir(maxReceiptEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if len(entries) >= maxReceiptEntries {
		return osprovision.ErrUnsafe
	}
	for _, entry := range entries {
		name := entry.Name()
		if !(strings.HasPrefix(name, ".approved-") && len(name) == len(".approved-")+64 || strings.HasPrefix(name, ".spent-") && len(name) == len(".spent-")+64) {
			return osprovision.ErrUnsafe
		}
	}
	return nil
}

func (a *ApprovalAuthority) consume(receipt osprovision.Receipt) error {
	if len(receipt.Nonce) != 64 || len(receipt.ProposalDigest) != 64 || !validOperator(receipt.Operator) {
		return osprovision.ErrAuthority
	}
	name := receiptName(receipt)
	fd, err := child(a.fd, ".approved-"+name, unix.O_RDONLY)
	if err != nil {
		return osprovision.ErrAuthority
	}
	f := os.NewFile(uintptr(fd), "approval")
	var s unix.Stat_t
	if err := unix.Fstat(fd, &s); err != nil || s.Mode&unix.S_IFMT != unix.S_IFREG || s.Nlink != 1 || int(s.Uid) != a.ownerUID || int(s.Gid) != a.ownerGID || s.Mode&07777 != 0600 || s.Size > 1024 || s.Size <= 0 {
		f.Close()
		return osprovision.ErrAuthority
	}
	data, err := io.ReadAll(io.LimitReader(f, 1025))
	f.Close()
	if err != nil || len(data) > 1024 {
		return osprovision.ErrAuthority
	}
	var stored storedApproval
	if err := json.Unmarshal(data, &stored); err != nil {
		return osprovision.ErrAuthority
	}
	want, _ := json.Marshal(receipt)
	got, _ := json.Marshal(stored.Receipt)
	if subtle.ConstantTimeCompare(want, got) != 1 || stored.ExpiresAt < time.Now().Unix() || stored.ExpiresAt > time.Now().Add(5*time.Minute).Unix()+1 {
		return osprovision.ErrAuthority
	}
	if err := unix.Renameat2(a.fd, ".approved-"+name, a.fd, ".spent-"+name, unix.RENAME_NOREPLACE); err != nil {
		return osprovision.ErrAuthority
	}
	return unix.Fsync(a.fd)
}
