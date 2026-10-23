//go:build !linux && !darwin && !windows

package credentialbroker

import "context"

func QueryStatus(context.Context, Config) (Status, error) { return Status{}, ErrUnsupported }
func ServeStatus(context.Context, Config) error           { return ErrUnsupported }
