//go:build !darwin

package macipc

import "context"

func ServeBrokerPolicy(context.Context, string) error { return ErrUnsupported }
