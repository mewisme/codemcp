//go:build linux || darwin

package worker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const maxCleanupBytes = 16 << 20

type rootCleanupStore struct {
	config    Config
	directory string
	open      func() (int, error)
	uid, gid  uint32
}

type cleanupRecord struct {
	Version   int                     `json:"version"`
	ConfigID  string                  `json:"config_id"`
	Lease     RootLease               `json:"lease"`
	Parent    FileIdentity            `json:"parent"`
	Sealed    map[string]FileIdentity `json:"sealed"`
	Completed bool                    `json:"completed"`
	Checksum  string                  `json:"checksum"`
}

type cleanupTransaction struct {
	store  *rootCleanupStore
	dir    int
	name   string
	record *cleanupRecord
}

func bindRootCleanupStore(slot *atomic.Pointer[rootCleanupStore], cfg Config, nonces *RootHelperNonceStore) error {
	if slot == nil || nonces == nil || rootHelperPrivileges() != nil || validateConfigPaths(cfg) != nil {
		return ErrUnprovisioned
	}
	fd, err := nonces.open()
	if err != nil {
		return err
	}
	unix.Close(fd)
	for _, path := range append([]string{cfg.StagingParent, cfg.LeaseDir}, cfg.OperatorConfigRoots...) {
		if path != "" && pathsOverlap(nonces.directory, path) {
			return ErrUnsafePath
		}
	}
	cfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	store := &rootCleanupStore{config: cfg, directory: nonces.directory, open: nonces.open}
	if slot.CompareAndSwap(nil, store) {
		return nil
	}
	previous := slot.Load()
	if previous == nil || previous.directory != store.directory || leaseConfigID(previous.config) != leaseConfigID(cfg) {
		return ErrUnprovisioned
	}
	return nil
}

func cleanupName(cfg Config, lease RootLease, parent FileIdentity) string {
	data, _ := json.Marshal(struct {
		Config string
		Lease  RootLease
		Parent FileIdentity
	}{leaseConfigID(cfg), lease, parent})
	sum := sha256.Sum256(data)
	return ".cleanup-" + hex.EncodeToString(sum[:])
}

func (s *rootCleanupStore) checkFile(dir, fd int, name string, max int64) (unix.Stat_t, error) {
	var st, linked unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&07777 != 0600 ||
		st.Uid != s.uid || st.Gid != s.gid || st.Nlink != 1 || st.Size < 0 || st.Size > max || workerStorageTrusted(fd) != nil ||
		unix.Fstatat(dir, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil || !sameLeaseFile(&st, &linked) {
		return st, ErrLease
	}
	return st, nil
}

func (s *rootCleanupStore) withLocked(ctx context.Context, lease RootLease, parent FileIdentity, fn func(*cleanupTransaction) error) error {
	if s == nil || s.open == nil || ctx == nil || ctx.Err() != nil || fn == nil || parent.Device == 0 || parent.Inode == 0 ||
		ValidateResourceRequest(s.config, lease.Request) != nil || lease.File.Device == 0 || lease.File.Inode == 0 {
		return ErrLease
	}
	dir, err := s.open()
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	name := cleanupName(s.config, lease, parent)
	lock, err := unix.Openat(dir, name+".lock", unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	if err != nil {
		return err
	}
	defer unix.Close(lock)
	if _, err = s.checkFile(dir, lock, name+".lock", 1); err != nil {
		return err
	}
	if unix.Flock(lock, unix.LOCK_EX|unix.LOCK_NB) != nil {
		return ErrLease
	}
	defer unix.Flock(lock, unix.LOCK_UN)
	st, err := s.checkFile(dir, lock, name+".lock", 1)
	if err != nil {
		return err
	}
	ready := false
	if st.Size == 1 {
		var state [1]byte
		if n, err := unix.Pread(lock, state[:], 0); err != nil || n != 1 || state[0] != 1 {
			return ErrLease
		}
		ready = true
	}
	record, err := s.read(dir, name+".json", lease, parent)
	if errors.Is(err, unix.ENOENT) && !ready {
		record = &cleanupRecord{Version: 1, ConfigID: leaseConfigID(s.config), Lease: lease, Parent: parent, Sealed: map[string]FileIdentity{}}
		err = s.write(dir, name+".json", record)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	if !ready {
		if len(record.Sealed) != 0 || record.Completed {
			return ErrLease
		}
		// Persist initialization before admitting ownership changes.
		if n, err := unix.Pwrite(lock, []byte{1}, 0); err != nil || n != 1 {
			return ErrLease
		}
		if syncWorkerLeaseFile(lock) != nil || unix.Fsync(dir) != nil || syncWorkerLeaseFile(lock) != nil {
			return ErrLease
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fn(&cleanupTransaction{store: s, dir: dir, name: name + ".json", record: record})
}

func (s *rootCleanupStore) read(dir int, name string, lease RootLease, parent FileIdentity) (*cleanupRecord, error) {
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	before, err := s.checkFile(dir, fd, name, maxCleanupBytes)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(file, maxCleanupBytes+1))
	if err != nil || len(data) > maxCleanupBytes {
		return nil, ErrLease
	}
	after, err := s.checkFile(dir, fd, name, maxCleanupBytes)
	if err != nil || before.Size != after.Size || before.Mtim != after.Mtim || before.Ctim != after.Ctim {
		return nil, ErrLease
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if rejectCleanupKeys(check, 0, false) != nil {
		return nil, ErrLease
	}
	if _, err := check.Token(); err != io.EOF {
		return nil, ErrLease
	}
	var record cleanupRecord
	decode := json.NewDecoder(bytes.NewReader(data))
	decode.DisallowUnknownFields()
	if decode.Decode(&record) != nil || record.Version != 1 || record.ConfigID != leaseConfigID(s.config) || record.Lease != lease || record.Parent != parent || record.Sealed == nil || len(record.Sealed) > 100001 || record.Checksum != cleanupChecksum(record) {
		return nil, ErrLease
	}
	if len(record.Sealed) > 0 && record.Sealed["."] != lease.File {
		return nil, ErrLease
	}
	for path, file := range record.Sealed {
		if !validCleanupRelative(path) || file.Device != lease.File.Device || file.Inode == 0 || path == "." && file != lease.File {
			return nil, ErrLease
		}
	}
	return &record, nil
}

func validCleanupRelative(path string) bool {
	return path != "" && utf8.ValidString(path) && !filepath.IsAbs(path) && filepath.Clean(path) == path && path != ".." && !strings.HasPrefix(path, "../") && !strings.ContainsRune(path, 0)
}

func rejectCleanupKeys(dec *json.Decoder, depth int, exact bool) error {
	if depth > 32 {
		return ErrLease
	}
	token, err := dec.Token()
	if err != nil {
		return ErrLease
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	if delim != '{' && delim != '[' {
		return ErrLease
	}
	seen := map[string]bool{}
	for dec.More() {
		childExact := false
		if delim == '{' {
			name, err := dec.Token()
			key, ok := name.(string)
			if err != nil || !ok {
				return ErrLease
			}
			if !exact {
				key = foldHelperJSONKey(key)
			}
			if seen[key] {
				return ErrLease
			}
			seen[key] = true
			childExact = depth == 0 && key == foldHelperJSONKey("sealed")
		}
		if rejectCleanupKeys(dec, depth+1, childExact) != nil {
			return ErrLease
		}
	}
	last, err := dec.Token()
	if err != nil || delim == '{' && last != json.Delim('}') || delim == '[' && last != json.Delim(']') {
		return ErrLease
	}
	return nil
}

func cleanupChecksum(record cleanupRecord) string {
	record.Checksum = ""
	data, _ := json.Marshal(record)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *rootCleanupStore) write(dir int, name string, record *cleanupRecord) (err error) {
	record.Checksum = cleanupChecksum(*record)
	data, err := json.Marshal(record)
	if err != nil || len(data) > maxCleanupBytes {
		return ErrLease
	}
	temp := name + ".tmp"
	fd, err := unix.Openat(dir, temp, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if errors.Is(err, unix.EEXIST) {
		fd, err = unix.Openat(dir, temp, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	}
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, unix.Close(fd)) }()
	if _, err = s.checkFile(dir, fd, temp, maxCleanupBytes); err != nil {
		return err
	}
	defer func() { _ = unix.Unlinkat(dir, temp, 0) }()
	if err = unix.Ftruncate(fd, 0); err != nil {
		return err
	}
	for len(data) > 0 {
		n, e := unix.Write(fd, data)
		if e != nil {
			return e
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	if err = syncWorkerLeaseFile(fd); err != nil {
		return err
	}
	if err = unix.Renameat(dir, temp, dir, name); err != nil {
		return err
	}
	if err = unix.Fsync(dir); err != nil {
		return err
	}
	return syncWorkerLeaseFile(fd)
}

func (t *cleanupTransaction) authorizeSeal(relative string, st unix.Stat_t) error {
	r := t.record
	file := FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}
	if r.Completed || !validCleanupRelative(relative) || file.Device != r.Lease.File.Device || file.Inode == 0 {
		return ErrLease
	}
	known, exists := r.Sealed[relative]
	if exists {
		if known != file {
			return ErrLease
		}
		return nil
	}
	if st.Uid != r.Lease.Request.WorkerUID && !(relative == "." && file == r.Lease.File && st.Uid == t.store.config.ControllerUID) {
		return ErrUnsafePath
	}
	if len(r.Sealed) >= 100001 {
		return ErrLease
	}
	r.Sealed[relative] = file
	return t.store.write(t.dir, t.name, r)
}

func (t *cleanupTransaction) complete() error {
	t.record.Completed = true
	return t.store.write(t.dir, t.name, t.record)
}
