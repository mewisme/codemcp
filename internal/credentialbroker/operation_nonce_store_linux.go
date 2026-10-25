//go:build linux

package credentialbroker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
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
	if err := syscall.Close(fd); err != nil {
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
	if err := syscall.Close(fd); err != nil {
		return nil, errors.Join(ErrOperationDenied, err)
	}
	return s, nil
}

func (s *DurableOperationNonceStore) openDirectory() (int, error) {
	if s == nil || s.brokerUID <= 0 || os.Getuid() != s.brokerUID || os.Geteuid() != s.brokerUID ||
		!filepath.IsAbs(s.directory) || filepath.Clean(s.directory) != s.directory || s.directory == "/" || strings.ContainsRune(s.directory, 0) {
		return -1, ErrOperationDenied
	}
	fd, err := syscall.Open("/", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return -1, errors.Join(ErrOperationDenied, err)
	}
	parts := strings.Split(strings.TrimPrefix(s.directory, "/"), "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			syscall.Close(fd)
			return -1, ErrOperationDenied
		}
		var st syscall.Stat_t
		if err = syscall.Fstat(fd, &st); err != nil {
			syscall.Close(fd)
			return -1, errors.Join(ErrOperationDenied, err)
		}
		if st.Mode&syscall.S_IFMT != syscall.S_IFDIR || st.Mode&0022 != 0 || (st.Uid != 0 && int(st.Uid) != s.brokerUID) {
			syscall.Close(fd)
			return -1, ErrOperationDenied
		}
		next, openErr := syscall.Openat(fd, part, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
		syscall.Close(fd)
		if openErr != nil {
			return -1, errors.Join(ErrOperationDenied, openErr)
		}
		fd = next
		if i == len(parts)-1 {
			if err = syscall.Fstat(fd, &st); err != nil {
				syscall.Close(fd)
				return -1, errors.Join(ErrOperationDenied, err)
			}
			if st.Mode&syscall.S_IFMT != syscall.S_IFDIR || st.Mode&07777 != 0700 || int(st.Uid) != s.brokerUID || st.Nlink < 2 {
				syscall.Close(fd)
				return -1, ErrOperationDenied
			}
		}
	}
	var filesystem syscall.Statfs_t
	if err := syscall.Fstatfs(fd, &filesystem); err != nil || !trustedNonceFilesystem(int64(filesystem.Type)) {
		syscall.Close(fd)
		return -1, ErrOperationDenied
	}
	return fd, nil
}

func trustedNonceFilesystem(kind int64) bool {
	switch uint32(kind) {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

func (s *DurableOperationNonceStore) ConsumeOperationNonce(ctx context.Context, identity OperationIdentity, nonce [16]byte) error {
	if ctx == nil || ctx.Err() != nil || !validOperationToken(identity.Controller, 128) || !validOperationToken(identity.Broker, 128) || identity.Controller == identity.Broker {
		return ErrOperationDenied
	}
	fd, err := s.openDirectory()
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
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
	marker, err := syscall.Openat(fd, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if err = syscall.Fsync(marker); err != nil {
		syscall.Close(marker)
		return errors.Join(ErrOperationDenied, err)
	}
	if err = syscall.Close(marker); err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if err = syscall.Fsync(fd); err != nil {
		return errors.Join(ErrOperationDenied, err)
	}
	if ctx.Err() != nil {
		return ErrOperationDenied
	}
	return nil
}
