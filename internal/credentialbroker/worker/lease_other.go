//go:build !linux && !darwin && !windows

package worker

func newLeaseStore(Config) (leaseStore, error) { return nil, ErrUnsupported }
