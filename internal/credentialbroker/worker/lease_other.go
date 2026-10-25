//go:build !linux

package worker

func newLeaseStore(Config) (leaseStore, error) { return nil, ErrUnsupported }
