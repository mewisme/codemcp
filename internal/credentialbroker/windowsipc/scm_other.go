//go:build !windows

package windowsipc

import "context"

func RunService(context.Context, Config) error { return ErrUnsupported }
