//go:build linux

package worker

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

type processRecord struct {
	Version       int          `json:"version"`
	ConfigID      string       `json:"config_id"`
	ExecutionID   string       `json:"execution_id"`
	CommandDigest string       `json:"command_digest"`
	Lease         RootLease    `json:"lease"`
	CgroupRoot    FileIdentity `json:"cgroup_root"`
	Cgroup        FileIdentity `json:"cgroup"`
	State         string       `json:"state"`
	ExitCode      int          `json:"exit_code"`
}

func (r processRecord) finishAbsentGroup() (processRecord, error) {
	switch r.State {
	case "reserved":
		if r.Cgroup != (FileIdentity{}) {
			return r, ErrLease
		}
	case "quiescent", "finished":
	default:
		return r, ErrLease
	}
	r.State = "finished"
	return r, nil
}

func (r processRecord) validate(cfg Config, configID string, root FileIdentity) error {
	if r.Version != 1 || r.ConfigID != configID || !lowerHex(configID, 64) || r.CgroupRoot != root || root.Device == 0 || root.Inode == 0 ||
		!lowerHex(r.ExecutionID, 32) || !lowerHex(r.CommandDigest, 64) ||
		validateRequest(cfg, r.Lease.Request) != nil || r.Lease.File.Device == 0 || r.Lease.File.Inode == 0 ||
		(r.Cgroup.Device == 0) != (r.Cgroup.Inode == 0) || r.ExitCode < -1 || r.ExitCode > 255 {
		return ErrLease
	}
	switch r.State {
	case "reserved":
		if r.ExitCode != -1 {
			return ErrLease
		}
	case "running":
		if r.Cgroup == (FileIdentity{}) || r.ExitCode != -1 {
			return ErrLease
		}
	case "quiescent":
		if r.Cgroup == (FileIdentity{}) {
			return ErrLease
		}
	case "finished":
	default:
		return ErrLease
	}
	return nil
}

func readProcessRecord(dir int, name string) (processRecord, error) {
	var record processRecord
	if len(name) != 37 || name[32:] != ".json" || !lowerHex(name[:32], 32) {
		return record, ErrLease
	}
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return record, errors.Join(ErrLease, err)
	}
	file := os.NewFile(uintptr(fd), "worker-process-record")
	defer file.Close()
	before, err := processRecordFile(dir, fd, name)
	if err != nil {
		return record, err
	}
	data, err := io.ReadAll(io.LimitReader(file, 16385))
	after, checkErr := processRecordFile(dir, fd, name)
	if err != nil || checkErr != nil || len(data) == 0 || len(data) > 16384 || !sameLeaseFile(&before, &after) ||
		before.Size != after.Size || before.Mtim != after.Mtim || before.Ctim != after.Ctim || int64(len(data)) != before.Size {
		return record, ErrLease
	}
	return decodeProcessRecord(data)
}

func decodeProcessRecord(data []byte) (processRecord, error) {
	var record processRecord
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' || len(data) > 16384 || rejectDuplicateHelperKeys(json.NewDecoder(bytes.NewReader(data)), 0) != nil {
		return record, ErrLease
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&record) != nil || dec.Decode(new(any)) != io.EOF {
		return processRecord{}, ErrLease
	}
	return record, nil
}

func processRecordFile(dir, fd int, name string) (unix.Stat_t, error) {
	var opened, linked unix.Stat_t
	if unix.Fstat(fd, &opened) != nil || opened.Mode&unix.S_IFMT != unix.S_IFREG || opened.Uid != 0 || opened.Gid != 0 ||
		opened.Mode&07777 != 0600 || opened.Nlink != 1 || opened.Size <= 0 || opened.Size > 16384 ||
		unix.Fstatat(dir, name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil || !sameLeaseFile(&opened, &linked) {
		return unix.Stat_t{}, ErrLease
	}
	return opened, nil
}

func writeProcessRecord(dir int, record processRecord, create bool) error {
	data, err := json.Marshal(record)
	if err != nil || len(data) == 0 || len(data) > 16384 {
		return ErrLease
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	temp := ".process-" + hex.EncodeToString(nonce[:])
	fd, err := unix.Openat(dir, temp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	file := os.NewFile(uintptr(fd), "worker-process-record")
	defer file.Close()
	defer unix.Unlinkat(dir, temp, 0)
	if n, err := file.Write(data); err != nil || n != len(data) {
		return ErrLease
	}
	if file.Sync() != nil || file.Close() != nil {
		return ErrLease
	}
	name := record.ExecutionID + ".json"
	if create {
		err = unix.Renameat2(dir, temp, dir, name, unix.RENAME_NOREPLACE)
	} else {
		if _, err := readProcessRecord(dir, name); err != nil {
			return err
		}
		err = unix.Renameat(dir, temp, dir, name)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	return unix.Fsync(dir)
}
