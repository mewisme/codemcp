//go:build !windows

package windowsipc

import "context"

func ServeServicePolicy(context.Context, string) error { return ErrUnsupported }
