//go:build linux || darwin

package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

// RootHelperNonceStore is a separately provisioned, root-owned replay journal.
// The unprivileged broker's nonce store intentionally cannot be opened by the
// root helper; their private stores and OS principals must never be conflated.
type RootHelperNonceStore struct{ directory string }

// NewRootHelperNonceStore never creates or repairs directories. Operator
// provisioning must install the separate root-owned 0700 store beforehand.
func NewRootHelperNonceStore(directory string) (*RootHelperNonceStore, error) {
	s := &RootHelperNonceStore{directory: directory}
	fd, err := s.open()
	if err != nil {
		return nil, err
	}
	_ = unix.Close(fd)
	return s, nil
}

func (s *RootHelperNonceStore) open() (int, error) {
	if s == nil || rootHelperPrivileges() != nil || !canonicalPath(s.directory) ||
		s.directory == "/" || strings.ContainsRune(s.directory, 0) {
		return -1, ErrUnprovisioned
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, errors.Join(ErrUnprovisioned, err)
	}
	parts := strings.Split(strings.TrimPrefix(s.directory, "/"), "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			_ = unix.Close(fd)
			return -1, ErrUnsafePath
		}
		var parent unix.Stat_t
		if unix.Fstat(fd, &parent) != nil || parent.Mode&unix.S_IFMT != unix.S_IFDIR ||
			parent.Uid != 0 || parent.Mode&0022 != 0 || workerStorageTrusted(fd) != nil {
			_ = unix.Close(fd)
			return -1, ErrUnsafePath
		}
		next, openErr := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		_ = unix.Close(fd)
		if openErr != nil {
			return -1, errors.Join(ErrUnsafePath, openErr)
		}
		fd = next
		if i == len(parts)-1 {
			var final unix.Stat_t
			if unix.Fstat(fd, &final) != nil || final.Mode&unix.S_IFMT != unix.S_IFDIR ||
				final.Uid != 0 || final.Gid != 0 || final.Mode&07777 != 0700 || !validWorkerDirectoryLinks(uint64(final.Nlink)) || workerStorageTrusted(fd) != nil {
				_ = unix.Close(fd)
				return -1, ErrUnsafePath
			}
		}
	}
	if leaseStorageTrusted(fd) != nil {
		_ = unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}

func (s *RootHelperNonceStore) ConsumeOperationNonce(ctx context.Context, identity credentialbroker.OperationIdentity, nonce [16]byte) (err error) {
	if ctx == nil || ctx.Err() != nil || len(identity.Controller) == 0 || len(identity.Controller) > 128 ||
		len(identity.Broker) == 0 || len(identity.Broker) > 128 || identity.Controller == identity.Broker {
		return ErrGrant
	}
	fd, err := s.open()
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	// Prefix and length frames prevent cross-domain nonce collisions.
	h := sha256.New()
	for _, part := range []string{"codemcp/root-helper/worker-grant/v1", identity.Controller, identity.Broker} {
		_, _ = h.Write([]byte{byte(len(part) >> 8), byte(len(part))})
		_, _ = h.Write([]byte(part))
	}
	_, _ = h.Write(nonce[:])
	name := hex.EncodeToString(h.Sum(nil))
	if ctx.Err() != nil {
		return ErrGrant
	}
	marker, err := unix.Openat(fd, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return errors.Join(ErrGrant, err)
	}
	defer func() { err = errors.Join(err, unix.Close(marker)) }()
	if err := syncWorkerLeaseFile(marker); err != nil {
		return errors.Join(ErrGrant, err)
	}
	if err := unix.Fsync(fd); err != nil || ctx.Err() != nil {
		return errors.Join(ErrGrant, err)
	}
	if err := syncWorkerLeaseFile(marker); err != nil {
		return errors.Join(ErrGrant, err)
	}
	return nil
}

// NewRootHelperGrantAuthority enables operation-scoped grants with a root-owned,
// independently durable replay store. It verifies grants but does not issue them or perform worker operations.
func NewRootHelperGrantAuthority(key []byte, brokerUID, controllerUID uint32, store *RootHelperNonceStore) (*HMACGrantAuthority, error) {
	if len(key) != 32 || brokerUID == 0 || controllerUID == 0 || brokerUID == controllerUID || store == nil {
		return nil, ErrGrant
	}
	fd, err := store.open()
	if err != nil {
		return nil, err
	}
	_ = unix.Close(fd)
	return newHMACGrantAuthority(key, brokerUID, controllerUID, store), nil
}

var _ credentialbroker.OperationNonceConsumer = (*RootHelperNonceStore)(nil)
