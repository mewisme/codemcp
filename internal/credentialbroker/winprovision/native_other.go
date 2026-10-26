//go:build !windows

package winprovision

import "context"

type Native struct{}
type NativeOperator struct{}

func (Native) Inspect(context.Context, Resource) (Observation, error) {
	return Observation{}, ErrUnsupported
}
func (Native) Create(context.Context, Resource) error                   { return ErrUnsupported }
func (Native) Repair(context.Context, Resource, Observation) error      { return ErrUnsupported }
func (Native) Restore(context.Context, Resource, Observation) error     { return ErrUnsupported }
func (Native) Remove(context.Context, Resource) error                   { return ErrUnsupported }
func (NativeOperator) ElevatedOperator(context.Context) (string, error) { return "", ErrUnsupported }
