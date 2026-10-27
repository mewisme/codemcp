//go:build linux || darwin

package credentialbroker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// DurableOperationNonceStore persists one marker per identity-bound nonce.
// Its directory must be provisioned separately under the broker's UID.
type DurableOperationNonceStore struct {
	directory string
	brokerUID int
}

func (s *DurableOperationNonceStore) validateForBroker(brokerUID int) error {
	if s == nil || s.brokerUID != brokerUID {
		return ErrOperationDenied
	}
	fd, err := s.openDirectory()
	if err != nil {
		return err
	}
	if err := unix.Close(fd); err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	return nil
}

func NewDurableOperationNonceStore(directory string, brokerUID int) (*DurableOperationNonceStore, error) {
	s := &DurableOperationNonceStore{directory: directory, brokerUID: brokerUID}
	fd, err := s.openDirectory()
	if err != nil {
		return nil, err
	}
	if err := unix.Close(fd); err != nil {
		return nil, errors.Join(ErrOperationDenied, err)
	}
	return s, nil
}

func (s *DurableOperationNonceStore) openDirectory() (int, error) {
	if s == nil || s.brokerUID <= 0 || os.Getuid() != s.brokerUID || os.Geteuid() != s.brokerUID ||
		!filepath.IsAbs(s.directory) || filepath.Clean(s.directory) != s.directory || s.directory == "/" || strings.ContainsRune(s.directory, 0) {
		return -1, ErrOperationDenied
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return -1, errors.Join(ErrOperationDenied, err)
	}
	parts := strings.Split(strings.TrimPrefix(s.directory, "/"), "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			unix.Close(fd)
			return -1, ErrOperationDenied
		}
		var st unix.Stat_t
		if err = unix.Fstat(fd, &st); err != nil {
			unix.Close(fd)
			return -1, errors.Join(ErrOperationDenied, err)
		}
		if st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0022 != 0 || (st.Uid != 0 && int(st.Uid) != s.brokerUID) || !operationStorageTrusted(fd) {
			unix.Close(fd)
			return -1, ErrOperationDenied
		}
		next, openErr := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
		unix.Close(fd)
		if openErr != nil {
			return -1, errors.Join(ErrOperationDenied, openErr)
		}
		fd = next
		if i == len(parts)-1 {
			if err = unix.Fstat(fd, &st); err != nil {
				unix.Close(fd)
				return -1, errors.Join(ErrOperationDenied, err)
			}
			if st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&07777 != 0700 || int(st.Uid) != s.brokerUID || !validNonceDirectoryLinks(uint64(st.Nlink)) {
				unix.Close(fd)
				return -1, ErrOperationDenied
			}
		}
	}
	if !operationStorageTrusted(fd) {
		unix.Close(fd)
		return -1, ErrOperationDenied
	}
	return fd, nil
}

func (s *DurableOperationNonceStore) ConsumeOperationNonce(ctx context.Context, identity OperationIdentity, nonce [16]byte) error {
	if ctx == nil || ctx.Err() != nil || !validOperationToken(identity.Controller, 128) || !validOperationToken(identity.Broker, 128) || identity.Controller == identity.Broker {
		return ErrOperationDenied
	}
	fd, err := s.openDirectory()
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	h := sha256.New()
	for _, item := range []string{"credentialbroker/nonce/v1", identity.Controller, identity.Broker} {
		h.Write([]byte{byte(len(item) >> 8), byte(len(item))})
		h.Write([]byte(item))
	}
	h.Write(nonce[:])
	name := hex.EncodeToString(h.Sum(nil))
	if ctx.Err() != nil {
		return ErrOperationDenied
	}
	marker, err := unix.Openat(fd, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if err = unix.Fsync(marker); err != nil {
		unix.Close(marker)
		return errors.Join(ErrOperationDenied, err)
	}
	if err = unix.Close(marker); err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if err = unix.Fsync(fd); err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if ctx.Err() != nil {
		return ErrOperationDenied
	}
	return nil
}
