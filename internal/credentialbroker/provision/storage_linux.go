//go:build linux

package provision

import (
	"bytes"
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	privateDirectoryMode = 0700
	privateKeyMode       = 0400
	privateDatabaseMode  = 0600
)

func ValidateStorage(cfg Config) error {
	key, err := inspectStorage(cfg)
	clearKey(&key)
	return err
}

// LoadBrokerKey reads only an externally provisioned key, after storage preflight.
func LoadBrokerKey(cfg Config) ([32]byte, error) {
	return inspectStorage(cfg)
}

func inspectStorage(cfg Config) ([32]byte, error) {
	var key [32]byte
	if err := validateConfig(cfg); err != nil {
		return key, err
	}
	root, err := openStorageRoot(cfg.StorageRoot, uint32(cfg.BrokerUID))
	if err != nil {
		return key, err
	}
	defer unix.Close(root)

	keyFD, _, err := openRegularFile(root, filepath.Base(cfg.KeyPath), uint32(cfg.BrokerUID), privateKeyMode, true, 32)
	if err != nil {
		return key, err
	}
	defer unix.Close(keyFD)

	dbName := filepath.Base(cfg.DatabasePath)
	dbFD, dbExists, err := openRegularFile(root, dbName, uint32(cfg.BrokerUID), privateDatabaseMode, false, -1)
	if err != nil {
		return key, err
	}
	if dbExists {
		defer unix.Close(dbFD)
		if err := checkSQLiteHeader(dbFD); err != nil {
			return key, err
		}
	}

	for _, name := range []string{dbName + "-wal", dbName + "-shm"} {
		fd, exists, err := openRegularFile(root, name, uint32(cfg.BrokerUID), privateDatabaseMode, false, -1)
		if err != nil {
			return key, err
		}
		if exists {
			unix.Close(fd)
			if !dbExists {
				return key, ErrIncompatible
			}
		}
	}
	if !dbExists && !cfg.AllowMissingDatabase {
		return key, ErrUnprovisioned
	}
	if !dbExists {
		for _, name := range []string{dbName, dbName + "-wal", dbName + "-shm"} {
			if err := requireAbsent(root, name); err != nil {
				return key, err
			}
		}
	}
	if err := readVerifiedKey(root, filepath.Base(cfg.KeyPath), keyFD, uint32(cfg.BrokerUID), &key); err != nil {
		clearKey(&key)
		return key, err
	}
	if key == ([32]byte{}) {
		clearKey(&key)
		return key, ErrUnprovisioned
	}
	return key, nil
}

func validateConfig(cfg Config) error {
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.WorkerUID <= 0 ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerUID == cfg.WorkerUID ||
		cfg.ControllerUID == cfg.WorkerUID ||
		unix.Getuid() != cfg.BrokerUID || unix.Geteuid() != cfg.BrokerUID {
		return ErrIdentity
	}
	if !canonicalAbsolute(cfg.StorageRoot) || cfg.StorageRoot == "/" ||
		!canonicalAbsolute(cfg.KeyPath) || !canonicalAbsolute(cfg.DatabasePath) ||
		filepath.Dir(cfg.KeyPath) != cfg.StorageRoot ||
		filepath.Dir(cfg.DatabasePath) != cfg.StorageRoot ||
		cfg.KeyPath == cfg.DatabasePath ||
		cfg.KeyPath == cfg.DatabasePath+"-wal" || cfg.KeyPath == cfg.DatabasePath+"-shm" ||
		strings.HasSuffix(cfg.DatabasePath, "-wal") || strings.HasSuffix(cfg.DatabasePath, "-shm") {
		return ErrUnsafePath
	}
	return nil
}

func canonicalAbsolute(path string) bool {
	return path != "" && filepath.IsAbs(path) && filepath.Clean(path) == path &&
		!strings.ContainsRune(path, 0)
}

func openStorageRoot(path string, brokerUID uint32) (int, error) {
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrUnsafePath
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || !safeAncestor(&st, brokerUID) {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
		next, err := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
		unix.Close(fd)
		fd = next
		if err := unix.Fstat(fd, &st); err != nil {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
		if i == len(parts)-1 {
			if !privateStorageRoot(&st, brokerUID) {
				unix.Close(fd)
				return -1, ErrUnsafePath
			}
		} else if !safeAncestor(&st, brokerUID) {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
	}
	var filesystem unix.Statfs_t
	if err := unix.Fstatfs(fd, &filesystem); err != nil || !protectedStorageFilesystem(int64(filesystem.Type)) {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}

func protectedStorageFilesystem(kind int64) bool {
	// Network and Windows-backed mounts cannot establish broker-only access from Linux UID/mode checks.
	switch uint32(kind) {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

func safeAncestor(st *unix.Stat_t, brokerUID uint32) bool {
	if st.Mode&unix.S_IFMT != unix.S_IFDIR || (st.Uid != 0 && st.Uid != brokerUID) {
		return false
	}
	if st.Mode&0022 == 0 {
		return true
	}
	return st.Uid == 0 && st.Mode&unix.S_ISVTX != 0
}

func privateStorageRoot(st *unix.Stat_t, brokerUID uint32) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFDIR && st.Uid == brokerUID &&
		st.Mode&07777 == privateDirectoryMode
}

func openRegularFile(dirFD int, name string, owner uint32, mode uint32, required bool, exactSize int64) (int, bool, error) {
	var before unix.Stat_t
	if err := unix.Fstatat(dirFD, name, &before, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if errors.Is(err, unix.ENOENT) {
			if required {
				return -1, false, ErrUnprovisioned
			}
			return -1, false, nil
		}
		return -1, false, ErrUnsafePath
	}
	if !privateRegularFile(&before, owner, mode, exactSize) {
		return -1, false, ErrUnsafePath
	}
	fd, err := unix.Openat(dirFD, name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, false, ErrUnsafePath
	}
	var opened, after unix.Stat_t
	if err := unix.Fstat(fd, &opened); err != nil ||
		!privateRegularFile(&opened, owner, mode, exactSize) || !sameFileState(&before, &opened) {
		unix.Close(fd)
		return -1, false, ErrUnsafePath
	}
	if err := unix.Fstatat(dirFD, name, &after, unix.AT_SYMLINK_NOFOLLOW); err != nil || !sameFileState(&opened, &after) {
		unix.Close(fd)
		return -1, false, ErrUnsafePath
	}
	return fd, true, nil
}

func privateRegularFile(st *unix.Stat_t, owner uint32, mode uint32, exactSize int64) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFREG && st.Uid == owner &&
		st.Mode&07777 == mode && st.Nlink == 1 && (exactSize < 0 || st.Size == exactSize)
}

func sameFileState(a, b *unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Uid == b.Uid && a.Gid == b.Gid &&
		a.Mode == b.Mode && a.Nlink == b.Nlink && a.Size == b.Size &&
		a.Ctim == b.Ctim && a.Mtim == b.Mtim
}

func requireAbsent(dirFD int, name string) error {
	var st unix.Stat_t
	if err := unix.Fstatat(dirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); errors.Is(err, unix.ENOENT) {
		return nil
	}
	return ErrIncompatible
}

func checkSQLiteHeader(fd int) error {
	var before, after unix.Stat_t
	if err := unix.Fstat(fd, &before); err != nil || before.Size < 512 || before.Size%512 != 0 {
		return ErrIncompatible
	}
	var header [16]byte
	n, err := unix.Pread(fd, header[:], 0)
	if err != nil || n != len(header) || !bytes.Equal(header[:], []byte("SQLite format 3\x00")) {
		return ErrIncompatible
	}
	if err := unix.Fstat(fd, &after); err != nil || !sameFileState(&before, &after) {
		return ErrIncompatible
	}
	return nil
}

func readVerifiedKey(rootFD int, name string, fd int, owner uint32, key *[32]byte) error {
	var before, after, current unix.Stat_t
	if err := unix.Fstat(fd, &before); err != nil || !privateRegularFile(&before, owner, privateKeyMode, 32) {
		return ErrUnsafePath
	}
	for offset := 0; offset < len(key); {
		n, err := unix.Pread(fd, key[offset:], int64(offset))
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil || n <= 0 {
			return ErrUnprovisioned
		}
		offset += n
	}
	var extra [1]byte
	n, err := unix.Pread(fd, extra[:], int64(len(key)))
	if err != nil || n != 0 {
		return ErrUnprovisioned
	}
	if err := unix.Fstat(fd, &after); err != nil || !privateRegularFile(&after, owner, privateKeyMode, 32) || !sameFileState(&before, &after) {
		return ErrUnsafePath
	}
	if err := unix.Fstatat(rootFD, name, &current, unix.AT_SYMLINK_NOFOLLOW); err != nil || !sameFileState(&after, &current) {
		return ErrUnsafePath
	}
	return nil
}

func clearKey(key *[32]byte) {
	for i := range key {
		key[i] = 0
	}
}
