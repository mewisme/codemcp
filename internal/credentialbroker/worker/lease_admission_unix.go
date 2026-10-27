//go:build linux || darwin

package worker

import (
	"context"
	"errors"

	"golang.org/x/sys/unix"
)

func withUnixOperationLease(ctx context.Context, cfg Config, lease RootLease, operation Operation, fn func(leaseRecord) error) error {
	if ctx == nil || ctx.Err() != nil || fn == nil {
		return ErrLease
	}
	switch operation {
	case OperationProvision, OperationVerify, OperationRelease, OperationLaunch:
	default:
		return ErrLease
	}
	var dir, lock int = -1, -1
	var admitted leaseRecord
	err := withBrokerLeaseFileIdentity(cfg, func() error {
		var err error
		dir, err = openLeaseDirectory(cfg)
		if err != nil {
			return err
		}
		lock, err = unix.Openat(dir, leaseLockFile, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		if err := checkLeaseFile(dir, lock, leaseLockFile, cfg); err != nil {
			return err
		}
		if err := unix.Flock(lock, unix.LOCK_SH|unix.LOCK_NB); err != nil {
			return err
		}
		if err := checkLeaseFile(dir, lock, leaseLockFile, cfg); err != nil {
			return err
		}
		j, err := readLeaseJournal(dir, cfg)
		if err != nil {
			return err
		}
		record, ok := j.Records[lease.Request.Root]
		if !ok || record.Lease != lease || ctx.Err() != nil {
			return ErrLease
		}
		switch operation {
		case OperationProvision:
			if record.State != "pending" {
				return ErrLease
			}
		case OperationVerify:
			if record.State != "pending" && record.State != "ready" {
				return ErrLease
			}
		case OperationLaunch:
			if record.State != "ready" || !lowerHex(record.SupervisorID, 64) {
				return ErrLease
			}
		case OperationRelease:
			if record.State != "releasing" {
				return ErrLease
			}
			parent, err := inspectStagingParentIdentity(cfg)
			if err != nil || parent != record.ReleaseParent {
				return ErrLease
			}
		}
		if ctx.Err() != nil {
			return ErrLease
		}
		admitted = record
		return nil
	})
	if dir >= 0 {
		defer unix.Close(dir)
	}
	if lock >= 0 {
		defer unix.Close(lock)
		defer unix.Flock(lock, unix.LOCK_UN)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	return fn(admitted)
}
