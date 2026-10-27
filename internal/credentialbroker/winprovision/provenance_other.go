//go:build !windows

package winprovision

import "context"

type NativeProvenance struct{}

func OpenNativeProvenance() (*NativeProvenance, error)          { return nil, ErrUnsupported }
func (NativeProvenance) Consume(context.Context, Receipt) error { return ErrUnsupported }
func (NativeProvenance) Append(context.Context, Record) error   { return ErrUnsupported }
func (NativeProvenance) LockMutation(context.Context) (func() error, error) {
	return nil, ErrUnsupported
}
