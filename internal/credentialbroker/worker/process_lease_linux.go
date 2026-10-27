//go:build linux

package worker

import (
	"context"

	"golang.org/x/sys/unix"
)

func processLeaseSupervisor(ctx context.Context, cfg Config, lease RootLease) (string, error) {
	if ctx == nil || ctx.Err() != nil || cfg.LeaseDir == "" {
		return "", ErrLease
	}
	var id string
	err := withBrokerLeaseFileIdentity(cfg, func() error {
		dir, err := openLeaseDirectory(cfg)
		if err != nil {
			return err
		}
		defer unix.Close(dir)
		lock, err := unix.Openat(dir, leaseLockFile, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return ErrLease
		}
		defer unix.Close(lock)
		if checkLeaseFile(dir, lock, leaseLockFile, cfg) != nil || unix.Flock(lock, unix.LOCK_SH|unix.LOCK_NB) != nil {
			return ErrLease
		}
		defer unix.Flock(lock, unix.LOCK_UN)
		if checkLeaseFile(dir, lock, leaseLockFile, cfg) != nil {
			return ErrLease
		}
		journal, err := readLeaseJournal(dir, cfg)
		if err != nil {
			return err
		}
		record, ok := journal.Records[lease.Request.Root]
		if !ok || record.Lease != lease || ctx.Err() != nil {
			return ErrLease
		}
		id = record.SupervisorID
		return nil
	})
	return id, err
}
