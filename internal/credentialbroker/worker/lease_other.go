//go:build !linux && !darwin

package worker

func newLeaseStore(Config) (leaseStore, error) { return nil, ErrUnsupported }
