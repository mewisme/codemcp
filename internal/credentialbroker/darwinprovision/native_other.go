//go:build !darwin

package darwinprovision

import "context"

type CommandRunner interface {
	Run(context.Context, string, ...string) ([]byte, error)
}

type SystemCommands struct{}

func (SystemCommands) Run(context.Context, string, ...string) ([]byte, error) {
	return nil, ErrUnsupported
}

type SystemHost struct{}

func NewSystemHost(CommandRunner) *SystemHost { return &SystemHost{} }
func (*SystemHost) Inspect(context.Context, Resource) (Observation, error) {
	return Observation{}, ErrUnsupported
}
func (*SystemHost) Apply(context.Context, Operation, Resource) error { return ErrUnsupported }
func (*SystemHost) Undo(context.Context, Operation, Resource) error  { return ErrUnsupported }
func (*SystemHost) Begin(context.Context, Proposal, Receipt) error   { return ErrUnsupported }
func (*SystemHost) Checkpoint(context.Context, Step) error           { return ErrUnsupported }
func (*SystemHost) Finish(context.Context) error                     { return ErrUnsupported }
func (*SystemHost) VerifyActivation(context.Context, Proposal) error { return ErrUnsupported }
func (*SystemHost) Close() error                                     { return nil }

type SystemAuthority struct{ Commands CommandRunner }

func (SystemAuthority) Consume(context.Context, Proposal, Receipt) error { return ErrUnsupported }
